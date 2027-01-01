import test from "node:test";
import assert from "node:assert/strict";
import { adapterSurface } from "./fixtures/adapter-surface.ts";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  OpencodeServerManager,
  createOpencodeServerWorker,
  resetOpencodeServerManagers,
} from "../src/adapters/workers/opencode.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";
import { createCore } from "../src/wire.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { seedState, wrapCoreWithState, emptyState } from "./fixtures/db-state.ts";
import { configureTimeZone } from "../src/domain/shared/time.ts";
import { seedPromptTree } from "./fixtures/prompts-seed.ts";

configureTimeZone("Asia/Shanghai");

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * In-process `opencode serve` double: Basic auth, session create/reuse, prompt/interrupt,
 * and one SSE stream whose frames the test drives by hand.
 */
function fakeOpencodeServer({ password = "pw-test-123", infoStatus = 200 } = {}) {
  const state = {
    password,
    requests: [],
    prompts: [],
    interrupts: [],
    sessions: new Map(),
    auths: [],
    push: null,
    sseController: null,
  };
  const expected = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const auth = request.headers.get("authorization");
      const body = request.method === "GET" ? null : await request.text();
      state.requests.push({ method: request.method, path: url.pathname, auth, body: body || null });
      state.auths.push(auth);

      if (url.pathname === "/api/event") {
        if (auth !== expected) return new Response("unauthorized", { status: 401 });
        const stream = new ReadableStream({
          start(controller) {
            state.sseController = controller;
            state.push = (event) => {
              try {
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
              } catch {}
            };
            state.push({ type: "server.connected", data: { stream: "test" } });
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/api/info") {
        if (infoStatus !== 200) return new Response("unauthorized", { status: infoStatus });
        if (auth !== expected) return new Response("unauthorized", { status: 401 });
        return Response.json({ version: "test", pid: 1 });
      }
      if (auth !== expected) return new Response("unauthorized", { status: 401 });
      if (url.pathname === "/api/session" && request.method === "POST") {
        const payload = JSON.parse(body || "{}");
        if (payload.id && !String(payload.id).startsWith("ses")) {
          return Response.json({ _tag: "InvalidRequestError", message: "bad id" }, { status: 400 });
        }
        const id = payload.id ?? `ses_auto_${state.sessions.size + 1}`;
        const existing = state.sessions.get(id);
        const session = existing ?? {
          id,
          parentID: payload.parentID ?? null,
          title: payload.title ?? null,
        };
        state.sessions.set(session.id, session);
        return Response.json({ data: session });
      }
      const prompt = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (prompt && request.method === "POST") {
        const payload = JSON.parse(body || "{}");
        state.prompts.push({ sessionId: prompt[1], ...payload });
        return Response.json({
          data: { id: `inbox-${state.prompts.length}`, sessionID: prompt[1], type: "user" },
        });
      }
      const interrupt = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/);
      if (interrupt && request.method === "POST") {
        state.interrupts.push(interrupt[1]);
        return Response.json({ interrupted: true });
      }
      return new Response("not-found", { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    state,
    stop: () => server.stop(true),
  };
}

/** A spawn-like child that prints the URL and password of the fake server. */
function fakeSpawner(server, { announcePassword = true } = {}) {
  const spawned = [];
  const spawn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.pid = 900000 + spawned.length;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = [];
    child.kill = (signal) => {
      child.killed.push(signal);
      queueMicrotask(() => child.emit("exit", 0, signal));
    };
    spawned.push({ bin, args, child, env: opts?.env });
    queueMicrotask(() => {
      child.stdout.emit("data", `server listening on ${server.url}\n`);
      if (announcePassword) child.stdout.emit("data", `server password ${server.state.password}\n`);
    });
    return child;
  };
  return { spawn, spawned };
}

function managerFor(server, overrides = {}) {
  const spawner = fakeSpawner(server, overrides);
  const manager = new OpencodeServerManager({
    bin: "opencode",
    cwd: "/tmp",
    deps: { spawn: spawner.spawn },
    idleMs: 0,
    ...overrides,
  });
  return { manager, spawned: spawner.spawned };
}

test("TC-OS1 server startup parses URL/password, proves auth, creates the session", async () => {
  const server = fakeOpencodeServer();
  const { manager, spawned } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_1", "th-abc");
  try {
    const state = await facade.state();
    assert.equal(state.sessionId, "ses_test_1");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].bin, "opencode");
    assert.deepEqual(spawned[0].args, ["serve", "--hostname=127.0.0.1", "--port=0"]);
    const expected = `Basic ${Buffer.from("opencode:pw-test-123").toString("base64")}`;
    assert.ok(server.state.auths.includes(expected), "every request carries Basic auth");
    const create = server.state.requests.find((row) => row.path === "/api/session");
    assert.deepEqual(JSON.parse(create.body), { id: "ses_test_1", title: "th-abc" });
    assert.equal(server.state.sessions.get("ses_test_1").title, "th-abc");
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS5 the worker factory resumes by session id when one is recorded, and retires the opencode pool", async () => {
  const server = fakeOpencodeServer();
  const spawner = fakeSpawner(server);
  try {
    const facade = createOpencodeServerWorker({
      bin: "opencode",
      cwd: "/tmp/opencode-server-os5",
      botId: "opencode",
      deps: { spawn: spawner.spawn },
      resumeSessionId: "ses_resume_5",
    });
    const state = await facade.state();
    assert.equal(state.sessionId, "ses_resume_5");
    assert.equal(spawner.spawned.length, 1);
    assert.deepEqual(spawner.spawned[0].args, ["serve", "--hostname=127.0.0.1", "--port=0"]);
    const create = server.state.requests.find((row) => row.path === "/api/session");
    assert.equal(JSON.parse(create.body).id, "ses_resume_5");

    assert.equal(typeof createWorkerFactory({ kind: "grok" }), "function");
    assert.equal(typeof createWorkerFactory({ kind: "pi" }), "function");
    assert.throws(
      () => createWorkerFactory({ kind: "unknown" }),
      /worker kind not registered: unknown/,
    );
    assert.equal(typeof createWorkerFactory({ kind: "opencode" }), "function");
  } finally {
    await resetOpencodeServerManagers();
    server.stop();
  }
});

test("TC-OS5b without a recorded id the factory lets OpenCode mint one", async () => {
  const server = fakeOpencodeServer();
  const spawner = fakeSpawner(server);
  try {
    const facade = createOpencodeServerWorker({
      bin: "opencode",
      session: "th-abc",
      cwd: "/tmp/opencode-server-os5b",
      botId: "opencode",
      deps: { spawn: spawner.spawn },
    });
    const state = await facade.state();
    assert.match(state.sessionId, /^ses_/);
    const create = server.state.requests.find((row) => row.path === "/api/session");
    const body = JSON.parse(create.body);
    assert.equal(
      Object.hasOwn(body, "id"),
      false,
      "relay must not invent an id when the DB has none",
    );
    assert.equal(body.title, "th-abc");
    assert.equal(server.state.sessions.get(state.sessionId).id, state.sessionId);
  } finally {
    await resetOpencodeServerManagers();
    server.stop();
  }
});

test("TC-OS2 a prompt emits activity and one terminal turn_settled, dropping tool-boundary text", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_2", "th-abc");
  const events = [];
  facade.onEvent((record) => events.push(record));
  try {
    await facade.state();
    await facade.prompt({ text: "hello" });
    assert.deepEqual(server.state.prompts[0], { sessionId: "ses_test_2", text: "hello" });

    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_2" } });
    server.state.push({
      type: "session.text.ended",
      data: { sessionID: "ses_test_2", assistantMessageID: "msg_a1", ordinal: 0, text: "partial" },
    });
    server.state.push({
      type: "session.step.ended",
      data: { sessionID: "ses_test_2", assistantMessageID: "msg_a1", finish: "tool-calls" },
    });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_2",
        assistantMessageID: "msg_a2",
        ordinal: 0,
        text: "final answer",
      },
    });
    server.state.push({
      type: "session.step.ended",
      data: { sessionID: "ses_test_2", assistantMessageID: "msg_a2", finish: "stop" },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_2" } });
    await tick(40);

    const types = events.map((record) => record.type);
    assert.equal(types[0], "turn_waiting");
    assert.ok(types.includes("turn_start"));
    assert.equal(types.at(-1), "turn_settled");
    assert.equal(
      events.some((record) => record.type === "message_end"),
      false,
    );
    const settled = events.find((record) => record.type === "turn_settled");
    assert.equal(settled?.text, "final answer");
    assert.equal(settled?.stopReason, "stop");
    assert.ok(!JSON.stringify(events).includes("partial"));
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS3 a replayed assistantMessageID emits no second terminal and no second settle", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_3", "th-abc");
  const events = [];
  facade.onEvent((record) => events.push(record));
  try {
    await facade.state();
    await facade.prompt({ text: "hello" });
    const replay = () => {
      server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_3" } });
      server.state.push({
        type: "session.text.ended",
        data: {
          sessionID: "ses_test_3",
          assistantMessageID: "msg_replayed",
          ordinal: 0,
          text: "once",
        },
      });
      server.state.push({
        type: "session.step.ended",
        data: { sessionID: "ses_test_3", assistantMessageID: "msg_replayed", finish: "stop" },
      });
      server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_3" } });
    };
    replay();
    await tick(30);
    replay();
    await tick(40);
    const settles = events.filter((record) => record.type === "turn_settled");
    assert.equal(settles.length, 1, "the replay is dropped by assistantMessageID");
    assert.equal(settles[0].text, "once");
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS21 prompt and steer carry attachments as file:// URIs", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_21", "th-abc");
  try {
    await facade.state();
    const imagePath = join(tmpdir(), "relay", "a.png");
    const imageUri = pathToFileURL(imagePath).href;
    const images = [{ type: "image", data: "aGk=", mimeType: "image/png", path: imagePath }];
    await facade.prompt({ text: "look at the image", images });
    assert.deepEqual(server.state.prompts[0], {
      sessionId: "ses_test_21",
      text: "look at the image",
      files: [{ uri: imageUri }],
    });
    // No execution frame has settled, so promptBusy is still true: steer takes the steer path.
    await facade.steer({ text: "add a note", images });
    assert.deepEqual(server.state.prompts[1], {
      sessionId: "ses_test_21",
      text: "add a note",
      files: [{ uri: imageUri }],
      delivery: "steer",
    });
    // An image without a path falls back to its data: URI — nothing is dropped.
    await facade.prompt({
      text: "no path",
      images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
    });
    assert.deepEqual(server.state.prompts[2], {
      sessionId: "ses_test_21",
      text: "no path",
      files: [{ uri: "data:image/png;base64,aGk=" }],
    });
    // Without images the body shape is unchanged — no files key.
    await facade.prompt({ text: "plain" });
    assert.deepEqual(server.state.prompts[3], { sessionId: "ses_test_21", text: "plain" });
    const tricky = join(tmpdir(), "relay", "my image #100%.png");
    await facade.prompt({
      text: "special path",
      images: [{ type: "image", data: "aGk=", mimeType: "image/png", path: tricky }],
    });
    assert.equal(fileURLToPath(server.state.prompts[4].files[0].uri), tricky);
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS22 an answer step and a background-result confirmation step each survive as their own message", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_22", "th-abc");
  const events = [];
  facade.onEvent((record) => events.push(record));
  try {
    await facade.state();
    const answer =
      "Regression scope: the dispatch in core.mjs and job_attachments, two places; other modules are unaffected.";
    const confirmation = "The background task is complete; the results match the table above.";
    await facade.prompt({ text: "What is the regression scope?" });
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_22" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_22",
        assistantMessageID: "msg_answer",
        ordinal: 0,
        text: answer,
      },
    });
    server.state.push({
      type: "session.step.ended",
      data: { sessionID: "ses_test_22", assistantMessageID: "msg_answer", finish: "stop" },
    });
    server.state.push({
      type: "session.tool.input.started",
      data: { sessionID: "ses_test_22", id: "toolu_1", name: "bash" },
    });
    server.state.push({
      type: "session.tool.called",
      data: { sessionID: "ses_test_22", id: "toolu_1" },
    });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_22",
        assistantMessageID: "msg_confirm",
        ordinal: 0,
        text: confirmation,
      },
    });
    server.state.push({
      type: "session.step.ended",
      data: { sessionID: "ses_test_22", assistantMessageID: "msg_confirm", finish: "stop" },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_22" } });
    await tick(40);

    const ends = events.filter((record) => record.type === "turn_settled");
    assert.equal(ends.length, 1, "one terminal carries both answer and confirmation");
    assert.equal(ends[0].text, `${answer}\n\n${confirmation}`);
    assert.equal(ends[0].stopReason, "stop");
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS23 a replayed text block does not join twice into the answer", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_23", "th-abc");
  const events = [];
  facade.onEvent((record) => events.push(record));
  try {
    await facade.state();
    await facade.prompt({ text: "hello" });
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_23" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_23",
        assistantMessageID: "msg_a",
        ordinal: 0,
        text: "first block",
      },
    });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_23",
        assistantMessageID: "msg_a",
        ordinal: 0,
        text: "first block",
      },
    });
    server.state.push({
      type: "session.step.ended",
      data: { sessionID: "ses_test_23", assistantMessageID: "msg_a", finish: "stop" },
    });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_23",
        assistantMessageID: "msg_b",
        ordinal: 0,
        text: "second block",
      },
    });
    server.state.push({
      type: "session.step.ended",
      data: { sessionID: "ses_test_23", assistantMessageID: "msg_b", finish: "stop" },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_23" } });
    await tick(40);

    const ends = events.filter((record) => record.type === "turn_settled");
    assert.equal(ends.length, 1);
    assert.equal(ends[0].text, "first block\n\nsecond block", "the replayed block joins once");
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS24 two text parts of one assistant message both survive", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_24", "th-abc");
  const events = [];
  facade.onEvent((record) => events.push(record));
  try {
    await facade.state();
    await facade.prompt({ text: "hello" });
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_24" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_24",
        assistantMessageID: "msg_one",
        ordinal: 0,
        text: "part one",
      },
    });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_24",
        assistantMessageID: "msg_one",
        ordinal: 1,
        text: "part two",
      },
    });
    server.state.push({
      type: "session.step.ended",
      data: { sessionID: "ses_test_24", assistantMessageID: "msg_one", finish: "stop" },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_24" } });
    await tick(40);

    const ends = events.filter((record) => record.type === "turn_settled");
    assert.equal(ends.length, 1);
    assert.equal(
      ends[0].text,
      "part one\n\npart two",
      "ordinal separates the parts of one message",
    );
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS6 child and unknown session events never reach a facade", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_6", "th-abc");
  const events = [];
  facade.onEvent((record) => events.push(record));
  try {
    await facade.state();
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_child_6" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_child_6",
        assistantMessageID: "msg_child",
        ordinal: 0,
        text: "child text",
      },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_child_6" } });
    server.state.push({
      type: "session.text.ended",
      data: { sessionID: "ses_tui_6", assistantMessageID: "msg_tui", ordinal: 0, text: "tui text" },
    });
    await tick(40);
    assert.deepEqual(
      events.filter((record) => record.type === "turn_settled"),
      [],
    );
    assert.equal(
      events.some((record) => record.type === "turn_settled"),
      false,
    );
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS7 a missing password fails startup and a 401 fails the acquire with auth in the reason", async () => {
  const noPassword = fakeOpencodeServer();
  const silent = managerFor(noPassword, { announcePassword: false, startupMs: 60 });
  const facade = silent.manager.sessionWorker("ses_test_7a");
  await assert.rejects(() => facade.state(), /opencode-server-startup timeout/);
  await silent.manager.close();
  noPassword.stop();

  const unauthorized = fakeOpencodeServer({ infoStatus: 401 });
  const denied = managerFor(unauthorized);
  const other = denied.manager.sessionWorker("ses_test_7b");
  await assert.rejects(() => other.state(), /401 auth/);
  await denied.manager.close();
  unauthorized.stop();
});

test("TC-OS9 an idle server stops, and the next facade restarts it with the same session id", async () => {
  const server = fakeOpencodeServer();
  const { manager, spawned } = managerFor(server, { idleMs: 30 });
  try {
    const first = manager.sessionWorker("ses_test_9", "th-abc");
    await first.state();
    assert.equal(spawned.length, 1);
    await tick(90);
    assert.deepEqual(spawned[0].child.killed, ["SIGTERM"]);
    assert.equal(first.exited(), true);

    const second = manager.sessionWorker("ses_test_9", "th-abc");
    const state = await second.state();
    assert.equal(spawned.length, 2, "the next message starts a new server");
    assert.equal(state.sessionId, "ses_test_9", "the session is resumed by id");
    const creates = server.state.requests.filter((row) => row.path === "/api/session");
    assert.deepEqual(
      creates.map((row) => JSON.parse(row.body).id),
      ["ses_test_9", "ses_test_9"],
    );
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS10 a server exit marks facades exited, notifies onExit and rejects a live turn", async () => {
  const server = fakeOpencodeServer();
  const { manager, spawned } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_10", "th-abc");
  const exits = [];
  facade.onExit((record) => exits.push(record));
  try {
    await facade.state();
    await facade.prompt({ text: "hello" });
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_10" } });
    await tick(20);
    spawned[0].child.emit("exit", 0, null);
    await tick(20);
    assert.equal(facade.exited(), true);
    assert.equal(exits.length, 1);

    const next = manager.sessionWorker("ses_test_10", "th-abc");
    await next.state();
    assert.equal(spawned.length, 2, "the next prompt restarts the server");
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS18 a tool call maps to tool_execution_start/end with the name from input.started", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const facade = manager.sessionWorker("ses_test_18", "key-18");
  const events = [];
  facade.onEvent((record) => events.push(record));
  try {
    await facade.state();
    await facade.prompt({ text: "run a tool" });
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_18" } });
    server.state.push({
      type: "session.tool.input.started",
      data: { sessionID: "ses_test_18", assistantMessageID: "msg_18", id: "call_18", name: "bash" },
    });
    server.state.push({
      type: "session.tool.called",
      data: {
        sessionID: "ses_test_18",
        assistantMessageID: "msg_18",
        id: "call_18",
        input: { command: "echo hi" },
      },
    });
    server.state.push({
      type: "session.tool.success",
      data: { sessionID: "ses_test_18", assistantMessageID: "msg_18", id: "call_18", content: [] },
    });
    await tick(40);
    const start = events.find((record) => record.type === "tool_execution_start");
    const end = events.find((record) => record.type === "tool_execution_end");
    assert.equal(start.toolCallId, "call_18");
    assert.equal(start.toolName, "bash", "the name comes from session.tool.input.started");
    assert.deepEqual(start.args, { command: "echo hi" });
    assert.equal(end.toolName, "bash");
    assert.equal(end.isError, false);
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS14 two sessions prompt at once and each answer stays on its own facade", async () => {
  const server = fakeOpencodeServer();
  const { manager, spawned } = managerFor(server);
  const a = manager.sessionWorker("ses_test_14a", "key-a");
  const b = manager.sessionWorker("ses_test_14b", "key-b");
  const eventsA = [];
  const eventsB = [];
  a.onEvent((record) => eventsA.push(record));
  b.onEvent((record) => eventsB.push(record));
  try {
    await Promise.all([a.state(), b.state()]);
    assert.equal(spawned.length, 1, "two sessions share one server");
    await Promise.all([a.prompt({ text: "a" }), b.prompt({ text: "b" })]);
    assert.deepEqual(server.state.prompts.map((row) => row.sessionId).sort(), [
      "ses_test_14a",
      "ses_test_14b",
    ]);

    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_14a" } });
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_14b" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_14b",
        assistantMessageID: "msg_14b",
        ordinal: 0,
        text: "answer-b",
      },
    });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_14a",
        assistantMessageID: "msg_14a",
        ordinal: 0,
        text: "answer-a",
      },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_14b" } });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_14a" } });
    await tick(40);

    const texts = (events) =>
      events.filter((record) => record.type === "turn_settled").map((record) => record.text);
    assert.deepEqual(texts(eventsA), ["answer-a"]);
    assert.deepEqual(texts(eventsB), ["answer-b"]);
  } finally {
    await manager.close();
    server.stop();
  }
});

/**
 * Minimal core harness so the orphan path is exercised with the real server facade:
 * a server-initiated turn must become one synthetic delivery to the original thread.
 */
function coreHarness({
  manager = null,
  sessionId = null,
  adapterOverrides = {},
  relay = null,
  deps = {},
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-opencode-server-"));
  const sessionsDir = join(dir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, "2026-01-01T00-00-00_fs-th-abc.jsonl"), "{}\n");
  const promptsDir = join(dir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  seedPromptTree(promptsDir, { message: "CONV {{text}}", identity: "COMMON {{text}}" });
  mkdirSync(join(promptsDir, "messages"), { recursive: true });
  for (const [name, body] of [
    ["stall-notice.md", "stall"],
    ["restart.md", "restart"],
    ["interrupt.md", "interrupt"],
    ["empty-prompt.md", "EMPTY"],
    ["loop-running.md", "loop-run"],
    ["loop-parked.md", "loop-park"],
    ["terminated-cancel.md", "cancel"],
    ["terminated-stalled.md", "stalled"],
    ["terminated-restart.md", "re"],
    ["terminated-loop.md", "tl"],
  ])
    writeFileSync(join(promptsDir, "messages", name), body);
  const configDir = join(dir, ".config/agent-relay");
  mkdirSync(configDir, { recursive: true });
  const config = {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    promptsDir,
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    cli: "agent-relay",
    readEnv: () => ({}),
    envFile: (name) => join(configDir, name),
    commandDir: () => join(configDir, "relay-fake.cmd"),
    ...(relay ? { options: { relay } } : {}),
  };
  const db = deps?.db ?? openStateDb(":memory:");
  seedState(db, emptyState());
  const replies = [];
  const adapter = {
    ...adapterSurface(),
    name: "fake",
    chunkLimit: 2000,
    timeoutMs: 1000,
    maxWorkers: 2,
    queueDepth: 2,
    worker: "stub",
    piBin: "/bin/true",
    replyRules: "RULES",
    sessionFor: (key) => `fs-${key}`,
    reply: async (inbound, text) => {
      replies.push({ key: inbound.key, text, channel: inbound.channel, replyTo: inbound.replyTo });
      return { messageId: `m-${replies.length}` };
    },
    postNotice: async () => ({ messageId: "n1" }),
    ...adapterOverrides,
  };
  const facade = manager ? manager.sessionWorker(sessionId, "th-abc") : null;
  const core = wrapCoreWithState(
    createCore({
      adapter,
      config,
      deps: {
        workerFactoryForKind: createWorkerFactory,
        ...(facade ? { workerFactory: () => facade } : {}),
        log: () => {},
        syntheticSettleMs: 30,
        workerIdleMs: 60_000,
        db,
        ...deps,
      },
    }),
    db,
  );
  return { core, replies, facade, config, dir, db };
}

function inbound(overrides = {}) {
  return {
    key: "th-abc",
    session: "fs-th-abc",
    dedupeId: "m1",
    authorId: "u-ok",
    text: "hello",
    channel: "C1",
    replyTo: "T1",
    messageId: "M1",
    ...overrides,
  };
}

async function until(predicate, { timeoutMs = 2_000, stepMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await tick(stepMs);
  }
  return predicate();
}

test("TC-OS11 a prompt-driven turn is delivered once by its job, not by the event subscription", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const { core, replies, facade } = coreHarness({ manager, sessionId: "ses_test_11" });
  try {
    await facade.state();
    assert.equal(await core.handle(inbound()), "accepted");
    assert.ok(
      await until(() => server.state.prompts.length === 1),
      "the prompt reached the server",
    );
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_11" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_11",
        assistantMessageID: "msg_11",
        ordinal: 0,
        text: "answer-11",
      },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_11" } });
    await tick(60);

    assert.deepEqual(
      replies.map((row) => row.text),
      ["answer-11"],
    );
    const job = Object.values(core.state.jobs)[0];
    assert.equal(job.status, "done");
    assert.equal(job.code, undefined);
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS17 core routes opencode through one shared server and reuses the session id", async () => {
  const server = fakeOpencodeServer();
  const spawner = fakeSpawner(server);
  const { core, replies } = coreHarness({
    adapterOverrides: { piBin: "opencode" },
    deps: { spawn: spawner.spawn },
  });
  try {
    assert.equal(await core.handle(inbound()), "accepted");
    assert.ok(
      await until(() => server.state.prompts.length === 1),
      "the prompt reached the server",
    );
    const sessionId = server.state.prompts[0].sessionId;
    assert.match(sessionId, /^ses_/);
    assert.equal(server.state.sessions.get(sessionId).id, sessionId);
    server.state.push({ type: "session.execution.started", data: { sessionID: sessionId } });
    server.state.push({
      type: "session.text.ended",
      data: { sessionID: sessionId, assistantMessageID: "msg_17a", ordinal: 0, text: "answer-17" },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: sessionId } });
    await tick(80);
    assert.deepEqual(
      replies.map((row) => row.text),
      ["answer-17"],
    );
    assert.equal(core.state.convs["th-abc"].agentSessionId, sessionId);

    assert.equal(
      await core.handle(inbound({ dedupeId: "m2", messageId: "M2", text: "again" })),
      "accepted",
    );
    assert.ok(
      await until(() => server.state.prompts.length === 2),
      "the second turn reached the server",
    );
    assert.equal(
      server.state.prompts[1].sessionId,
      sessionId,
      "the session id is resumed, not re-created",
    );
    assert.equal(spawner.spawned.length, 1, "one server per bot");
    server.state.push({ type: "session.execution.started", data: { sessionID: sessionId } });
    server.state.push({
      type: "session.text.ended",
      data: { sessionID: sessionId, assistantMessageID: "msg_17b", ordinal: 0, text: "answer-18" },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: sessionId } });
    await tick(80);
    assert.deepEqual(
      replies.map((row) => row.text),
      ["answer-17", "answer-18"],
    );
  } finally {
    await resetOpencodeServerManagers();
    server.stop();
  }
});

test("TC-OS19 a 401 while acquiring the server ends the turn as E2001 with the auth reason", async () => {
  const server = fakeOpencodeServer({ infoStatus: 401 });
  const spawner = fakeSpawner(server);
  const { core, replies } = coreHarness({
    adapterOverrides: { piBin: "opencode" },
    deps: { spawn: spawner.spawn },
  });
  try {
    await core.handle(inbound());
    assert.ok(
      await until(() => replies.length > 0),
      `expected a failure reply, got ${JSON.stringify(replies)}`,
    );
    const job = Object.values(core.state.jobs)[0];
    assert.equal(job.status, "failed");
    assert.equal(job.code, "E2001");
    assert.match(job.raw, /401 auth/);
    assert.match(
      replies.map((row) => row.text).join(""),
      /^E2001:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} It never started$/m,
    );
  } finally {
    await resetOpencodeServerManagers();
    server.stop();
  }
});

test("TC-OS12 a server-initiated turn with no active job becomes one synthetic delivery", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const { core, replies, facade } = coreHarness({ manager, sessionId: "ses_test_12" });
  try {
    await facade.state();
    await core.handle(inbound());
    assert.ok(await until(() => server.state.prompts.length === 1));
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_12" } });
    server.state.push({
      type: "session.text.ended",
      data: { sessionID: "ses_test_12", assistantMessageID: "msg_12a", ordinal: 0, text: "first" },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_12" } });
    await tick(80);
    assert.deepEqual(
      replies.map((row) => row.text),
      ["first"],
    );

    // The subagent finishes later: the server starts a turn of its own, no prompt in flight.
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_12" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_12",
        assistantMessageID: "msg_12b",
        ordinal: 0,
        text: "auto-wake-body",
      },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_12" } });
    await tick(120);

    const wake = replies.find((row) => row.text === "auto-wake-body");
    assert.ok(wake, `expected the wake turn in ${JSON.stringify(replies)}`);
    assert.equal(wake.key, "th-abc");
    assert.equal(replies.filter((row) => row.text === "auto-wake-body").length, 1);

    // A replay of the same assistantMessageID is not delivered twice.
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_12" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_12",
        assistantMessageID: "msg_12b",
        ordinal: 0,
        text: "auto-wake-body",
      },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_test_12" } });
    await tick(80);
    assert.equal(replies.filter((row) => row.text === "auto-wake-body").length, 1);

    // Child/unknown sessions never deliver on the parent's thread.
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_child_12" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_child_12",
        assistantMessageID: "msg_12c",
        ordinal: 0,
        text: "child-text",
      },
    });
    server.state.push({ type: "session.execution.succeeded", data: { sessionID: "ses_child_12" } });
    await tick(60);
    assert.equal(
      replies.some((row) => row.text === "child-text"),
      false,
    );
  } finally {
    await manager.close();
    server.stop();
  }
});

test("TC-OS13 an interrupted turn is not delivered as an answer", async () => {
  const server = fakeOpencodeServer();
  const { manager } = managerFor(server);
  const { core, replies, facade } = coreHarness({ manager, sessionId: "ses_test_13" });
  try {
    await facade.state();
    await core.handle(inbound());
    assert.ok(await until(() => server.state.prompts.length === 1));
    server.state.push({ type: "session.execution.started", data: { sessionID: "ses_test_13" } });
    server.state.push({
      type: "session.text.ended",
      data: {
        sessionID: "ses_test_13",
        assistantMessageID: "msg_13",
        ordinal: 0,
        text: "half an answer",
      },
    });
    const aborting = facade.abort();
    assert.ok(await until(() => server.state.interrupts.length === 1));
    server.state.push({
      type: "session.execution.interrupted",
      data: { sessionID: "ses_test_13", reason: "user" },
    });
    await aborting;
    await tick(60);
    assert.equal(server.state.interrupts.includes("ses_test_13"), true);
    assert.equal(
      replies.some((row) => String(row.text).includes("half an answer")),
      false,
    );
  } finally {
    await manager.close();
    server.stop();
  }
});

// Real-binary integration, opt-in only: `OPENCODE_E2E=1 bun test test/opencode-server.test.ts`.
// Kept out of `bun test`'s normal path because it needs opencode on PATH, credentials and the network.
test(
  "TC-OS20 real opencode serve: a subagent wake reaches the parent session over SSE",
  {
    skip:
      process.env.OPENCODE_E2E === "1" ? false : "set OPENCODE_E2E=1 to run the real-binary case",
    timeout: 360_000,
  },
  async () => {
    const manager = new OpencodeServerManager({
      bin: "opencode",
      cwd: process.cwd(),
      idleMs: 0,
    });
    const parentId = manager.newSessionId();
    const parent = manager.sessionWorker(parentId, "e2e-parent");
    try {
      await parent.state();
      const events = [];
      parent.onEvent((record) => events.push({ ...record, at: Date.now() }));
      const textOf = (record) => String(record.text ?? "");
      await parent.prompt({
        text:
          "Use the subagent tool (agent explore) with a task that runs `sleep 5` in the shell " +
          "and then replies with exactly PONG-POC. Dispatch the subagent and end this turn " +
          "immediately without waiting, and do not repeat PONG-POC yourself. When its result " +
          "comes back, reply with the exact text it returned and nothing else.",
      });
      // A turn the relay did not prompt: it starts after the first execution settled.
      const deadline = Date.now() + 300_000;
      let wake = null;
      let firstSettle = null;
      while (Date.now() < deadline && !wake) {
        firstSettle = events.find((record) => record.type === "turn_settled") ?? null;
        if (firstSettle) {
          wake =
            events.find(
              (record) =>
                record.type === "turn_settled" &&
                record.at > firstSettle.at &&
                textOf(record).includes("PONG-POC"),
            ) ?? null;
        }
        if (!wake) await tick(1_000);
      }
      assert.ok(
        firstSettle,
        `expected the first turn to settle, got ${JSON.stringify(events.map((record) => record.type))}`,
      );
      assert.ok(
        wake,
        `expected a server-initiated parent turn carrying PONG-POC after the first settle, got ${JSON.stringify(events.filter((record) => record.type === "turn_settled").map(textOf))}`,
      );
    } finally {
      await manager.close();
    }
  },
);

test("TC-OS25 opencode server strips relay turn env from its spawn env", async () => {
  const server = fakeOpencodeServer();
  const { manager, spawned } = managerFor(server, {
    env: {
      AGENT_RELAY_CONFIG_DIR: "/tmp/opencode-cfg",
      AGENT_RELAY_CONVERSATION_ID: "42",
      AGENT_RELAY_LOOP_ROUND_ID: "7",
      AGENT_RELAY_BOT: "opencode",
      AGENT_RELAY_CHANNEL: "C1",
      AGENT_RELAY_THREAD: "T1",
      AGENT_RELAY_SELF_CHAIN: "2",
      AGENT_RELAY_PLATFORM: "slack",
      AGENT_RELAY_KEY: "legacy",
    },
  });
  const facade = manager.sessionWorker("ses_test_25", "th-abc");
  try {
    await facade.state();
    assert.equal(spawned.length, 1);
    const env = spawned[0].env ?? {};
    assert.equal(env.AGENT_RELAY_CONFIG_DIR, "/tmp/opencode-cfg");
    for (const name of [
      "AGENT_RELAY_CONVERSATION_ID",
      "AGENT_RELAY_LOOP_ROUND_ID",
      "AGENT_RELAY_BOT",
      "AGENT_RELAY_CHANNEL",
      "AGENT_RELAY_THREAD",
      "AGENT_RELAY_SELF_CHAIN",
      "AGENT_RELAY_PLATFORM",
      "AGENT_RELAY_KEY",
    ])
      assert.equal(env[name], undefined, `${name} stripped from the opencode server`);
  } finally {
    await manager.close();
    server.stop();
  }
});
