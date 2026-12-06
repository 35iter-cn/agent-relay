import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createGrokWorker } from "../src/workers/grok.mjs";
import { createWorkerFactory, workerKindFromBin } from "../src/workers/index.mjs";

function fakeAcpChild() {
  const child = new EventEmitter();
  child.pid = 424242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const line = String(chunk).trim();
      child.written.push(JSON.parse(line));
      const msg = child.written.at(-1);
      queueMicrotask(() => {
        if (msg.method === "initialize") {
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "cached_token" }] } })}\n`);
        } else if (msg.method === "authenticate") {
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
        } else if (msg.method === "session/new") {
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-grok-1" } })}\n`);
        } else if (msg.method === "session/load") {
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId ?? "sess-loaded" } })}\n`);
        } else if (msg.method === "session/prompt") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "你好来自 grok" } } },
            })}\n`,
          );
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`);
        } else if (msg.method === "session/cancel") {
          // notification — no response
        }
      });
      return true;
    },
    end: () => {},
  };
  child.kill = () => child.emit("exit", 0, null);
  return child;
}

test("TC-MB13 workerKindFromBin maps grok binaries", () => {
  assert.equal(workerKindFromBin("grok"), "grok");
  assert.equal(workerKindFromBin("/usr/local/bin/grok"), "grok");
  assert.equal(workerKindFromBin("pi"), "pi");
  assert.equal(typeof createWorkerFactory({ kind: "grok" }), "function");
});

test("TC-MB13b grok ACP worker handshakes, prompts, and emits Pi-shaped settle events", async () => {
  const child = fakeAcpChild();
  const events = [];
  const worker = createGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  worker.onEvent((record) => events.push(record.type));
  const state = await worker.state();
  assert.equal(state.sessionId, "sess-grok-1");
  assert.ok(child.written.some((m) => m.method === "initialize"));
  assert.ok(child.written.some((m) => m.method === "authenticate"));
  assert.ok(child.written.some((m) => m.method === "session/new"));

  const disposition = await worker.prompt({ text: "hi" });
  assert.equal(disposition, "started");
  assert.ok(events.includes("turn_waiting"), `expected turn_waiting before content, got ${events}`);
  assert.ok(events.includes("turn_start"), `expected turn_start on first content, got ${events}`);
  assert.ok(events.includes("message_end"));
  assert.ok(events.includes("agent_settled"));
  assert.ok(events.indexOf("turn_waiting") < events.indexOf("turn_start"));
  const prompt = child.written.find((m) => m.method === "session/prompt");
  assert.equal(prompt.params.sessionId, "sess-grok-1");
  assert.match(JSON.stringify(prompt.params.prompt), /hi/);

  await worker.abort();
  assert.ok(child.written.some((m) => m.method === "session/cancel" && m.id == null));
});

test("TC-MB13c grok ACP resumes with session/load when resumeSessionId is set", async () => {
  const child = fakeAcpChild();
  const worker = createGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    resumeSessionId: "sess-prior",
    deps: { spawn: () => child },
  });
  const state = await worker.state();
  assert.equal(state.sessionId, "sess-prior");
  assert.ok(child.written.some((m) => m.method === "session/load" && m.params?.sessionId === "sess-prior"));
  assert.equal(
    child.written.some((m) => m.method === "session/new"),
    false,
    "must not open a fresh ACP session when resume succeeds",
  );
  await worker.close();

});

function fakeAcpChildWithFrames(frames) {
  const child = fakeAcpChild();
  const write = child.stdin.write;
  child.stdin.write = (chunk) => {
    const msg = JSON.parse(String(chunk).trim());
    if (msg.method !== "session/prompt") return write(chunk);
    child.written.push(msg);
    queueMicrotask(() => {
      for (const frame of frames) {
        child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: frame } })}\n`);
      }
      child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`);
    });
    return true;
  };
  return child;
}

test("TC-MB13d text before a tool call closes as toolUse, so only the closing message reaches Slack", async () => {
  const child = fakeAcpChildWithFrames([
    { sessionUpdate: "agent_thought_chunk", content: { text: "先想想" } },
    { sessionUpdate: "agent_message_chunk", content: { text: "先跑一下本机时间。" } },
    { sessionUpdate: "tool_call", toolCallId: "c1", title: "date" },
    { sessionUpdate: "tool_call_update", toolCallId: "c1" },
    { sessionUpdate: "agent_message_chunk", content: { text: "现在是下午 3:09。" } },
  ]);
  const worker = createGrokWorker({ bin: "grok", session: "slack-1-grok", cwd: "/tmp", deps: { spawn: () => child } });
  const ends = [];
  worker.onEvent((record) => {
    if (record.type === "message_end") ends.push(record.message);
  });
  await worker.state();
  await worker.prompt({ text: "现在几点" });
  assert.equal(ends.length, 2, "one message per tool-call boundary plus the closing one");
  assert.equal(ends[0].stopReason, "toolUse", "the pre-tool narration is dropped by core");
  assert.equal(ends[0].content[0].text, "先跑一下本机时间。");
  assert.equal(ends[1].stopReason, "stop");
  assert.equal(ends[1].content[0].text, "现在是下午 3:09。");
  assert.ok(!JSON.stringify(ends).includes("先想想"), "thought chunks never become messages");
});

function fakeAcpHeldChild() {
  const child = fakeAcpChild();
  const write = child.stdin.write;
  child.stdin.write = (chunk) => {
    const msg = JSON.parse(String(chunk).trim());
    if (msg.method === "session/prompt") {
      child.written.push(msg);
      child.heldPromptId = msg.id;
      queueMicrotask(() =>
        child.stdout.emit(
          "data",
          `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "半截" } } } })}\n`,
        ),
      );
      return true;
    }
    if (msg.method === "session/cancel") {
      child.written.push(msg);
      queueMicrotask(() => {
        child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: child.heldPromptId, result: { stopReason: "cancelled" } })}\n`);
        child.heldPromptId = null;
      });
      return true;
    }
    return write(chunk);
  };
  return child;
}

test("TC-MB13e a cancelled grok turn settles with aborted, not as a lost answer", async () => {
  const child = fakeAcpHeldChild();
  const worker = createGrokWorker({ bin: "grok", session: "slack-1-grok", cwd: "/tmp", deps: { spawn: () => child } });
  const settled = [];
  worker.onEvent((record) => {
    if (record.type === "agent_settled") settled.push(record);
  });
  await worker.state();
  const running = worker.prompt({ text: "跑一下" });
  await new Promise((r) => setTimeout(r, 20));
  await worker.abort();
  await running;

  assert.equal(settled.length, 1);
  assert.equal(settled[0].stopReason, "aborted", "ACP's cancelled turn keeps its own word for it");
  assert.equal(settled[0].aborted, true, "core reads this flag instead of guessing the round lost its answer");
});
