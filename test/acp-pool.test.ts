import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { GrokPoolManager, GrokPool, resetGrokPoolManagers } from "../src/adapters/workers/grok.ts";
import { ClaudePool } from "../src/adapters/workers/claude.ts";
import { OmpPool } from "../src/adapters/workers/omp-pool.ts";
import { CodexPool } from "../src/adapters/workers/codex.ts";
import { ACP_CLIENT_CAPABILITIES } from "../src/adapters/workers/acp-pool.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";

function fakePoolChild({
  sessions = {},
  close = true,
  hold = false,
  stopReason = "end_turn",
  chunks = true,
  steering = false,
} = {}) {
  const child = new EventEmitter();
  child.pid = 515151;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  let sessionSeq = 0;
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const line = String(chunk).trim();
      child.written.push(JSON.parse(line));
      const msg = child.written.at(-1);
      queueMicrotask(() => {
        if (msg.method === "initialize") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: {
                  loadSession: true,
                  sessionCapabilities: close ? { close: {} } : {},
                },
                ...(steering ? { _meta: { steering: { supported: true } } } : {}),
              },
            })}\n`,
          );
        } else if (msg.method === "authenticate") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`,
          );
        } else if (msg.method === "session/new") {
          sessionSeq += 1;
          const sessionId = `sess-${sessionSeq}`;
          sessions[sessionId] = true;
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId } })}\n`,
          );
        } else if (msg.method === "session/load") {
          const sessionId = msg.params?.sessionId ?? "sess-loaded";
          sessions[sessionId] = true;
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId } })}\n`,
          );
        } else if (msg.method === "session/prompt") {
          const sid = msg.params?.sessionId;
          if (chunks) {
            child.stdout.emit(
              "data",
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: sid,
                  update: { sessionUpdate: "agent_message_chunk", content: { text: `hi-${sid}` } },
                },
              })}\n`,
            );
          }
          if (hold) {
            // A turn that only ends when the client cancels it.
            child.heldPromptId = msg.id;
            return;
          }
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason } })}\n`,
          );
        } else if (msg.method === "_session/steering") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: "injected" } })}\n`,
          );
        } else if (msg.method === "session/close") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`,
          );
        } else if (msg.method === "session/cancel") {
          // A real agent answers the cancelled prompt with `cancelled`; the pool turns
          // that into `aborted` on the settled event.
          if (child.heldPromptId != null) {
            child.stdout.emit(
              "data",
              `${JSON.stringify({ jsonrpc: "2.0", id: child.heldPromptId, result: { stopReason: "cancelled" } })}\n`,
            );
            child.heldPromptId = null;
          }
        }
      });
      return true;
    },
    end: () => {},
  };
  child.kill = () => child.emit("exit", 0, null);
  return child;
}

test("TC-AP1 open two sessions on one pid; frames route by sessionId", async () => {
  const child = fakePoolChild();
  const byKey = new Map();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    byKey,
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const a = await pool.open({ key: "k-a" });
  const b = await pool.open({ key: "k-b" });
  assert.notEqual(a.sessionId, b.sessionId);
  assert.equal(pool.pid, 515151);
  assert.equal(pool.slots.size, 2);
  assert.equal(byKey.get("k-a").sessionId, a.sessionId);
  assert.equal(byKey.get("k-b").sessionId, b.sessionId);

  const eventsA = [];
  const eventsB = [];
  pool.onEvent(a.sessionId, (r) => eventsA.push(r.type));
  pool.onEvent(b.sessionId, (r) => eventsB.push(r.type));
  await pool.prompt({ sessionId: a.sessionId, text: "a" });
  await pool.prompt({ sessionId: b.sessionId, text: "b" });
  assert.ok(eventsA.includes("turn_waiting"));
  assert.ok(eventsA.includes("turn_start"));
  assert.ok(eventsA.includes("turn_settled"));
  assert.ok(eventsB.includes("turn_start"));
  assert.ok(eventsA.indexOf("turn_waiting") < eventsA.indexOf("turn_start"));
});

test("TC-AP2 maxSessions full refuses another open on same pool", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 1, maxAgeMs: 60_000 },
  });
  await pool.open({ key: "k1" });
  await assert.rejects(() => pool.open({ key: "k2" }), /acp-pool-full/);
});

test("TC-AP4 closeSession clears slot and byKey", async () => {
  const child = fakePoolChild();
  const byKey = new Map();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    byKey,
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-close" });
  assert.equal(byKey.has("k-close"), true);
  const closed = await pool.closeSession(sessionId);
  assert.deepEqual(closed, { sessionId, closed: true, supported: true });
  assert.equal(pool.slots.has(sessionId), false);
  assert.equal(byKey.has("k-close"), false);
  // Real initialize nests close under agentCapabilities; the pool must send the request.
  assert.ok(
    child.written.some((msg) => msg.method === "session/close"),
    "session/close is written",
  );
});

test("TC-AP4b an agent without close capability drops the slot without a session/close", async () => {
  const child = fakePoolChild({ close: false });
  const byKey = new Map();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    byKey,
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-noclose" });
  const closed = await pool.closeSession(sessionId);
  assert.deepEqual(closed, { sessionId, closed: false, supported: false });
  assert.equal(pool.slots.has(sessionId), false);
  assert.equal(byKey.has("k-noclose"), false);
  assert.equal(
    child.written.some((msg) => msg.method === "session/close"),
    false,
  );
});

test("TC-AP5 recycle closes without respawn; openedAt stays until next spawn", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  await pool.open({ key: "k-r" });
  const openedAt = pool.openedAt;
  assert.ok(openedAt > 0);
  assert.equal(pool.busy(), true, "an opened, unprompted slot is still claimed by this acquire");
  const sessionId = [...pool.slots.keys()][0];
  await pool.prompt({ sessionId, text: "hi" });
  assert.equal(pool.busy(), false, "prompt takes over the claim; the turn is settled");
  await pool.recycle();
  assert.equal(pool.slots.size, 0);
  assert.equal(pool.pid, null);
  // openedAt retained until next ensureProcess; recycle must not immediately respawn.
  assert.equal(pool.openedAt, openedAt);
});

test("TC-AP7 sessionWorker facade exposes poolId and routes prompt", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-w" });
  const worker = pool.sessionWorker(sessionId, "k-w");
  assert.equal(worker.poolId, pool.id);
  assert.equal(worker.acpSessionId, sessionId);
  const events = [];
  worker.onEvent((r) => events.push(r.type));
  await worker.prompt({ text: "via-facade" });
  assert.ok(events.includes("turn_settled"));
});

test("TC-AP7b child session updates do not deliver on unknown child id", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    kind: "grok",
    bin: "grok",
    cwd: "/tmp",
    defaultArgs: ["agent", "stdio"],
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
    handshake: async ({ request }) => request("initialize", { protocolVersion: 1 }),
  });
  const { sessionId } = await pool.open({ key: "k-parent" });
  const delivered = [];
  pool.onEvent(sessionId, (r) => delivered.push(r.type));
  // Simulate child-session update that is not yet mapped — activity only, no delivery.
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-unknown",
        update: { sessionUpdate: "agent_message_chunk", content: { text: "secret" } },
      },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(delivered.includes("turn_start"), false);
  assert.equal(delivered.includes("message_update"), false);
});

test("TC-AP14 nested child updates are activity only, not merged into the parent answer", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-parent2" });
  const events = [];
  pool.onEvent(sessionId, (r) => events.push(r));
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionId: "child-1",
          sessionUpdate: "agent_message_chunk",
          content: { text: "subagent narration" },
        },
      },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pool.childToParent.get("child-1"), sessionId);
  assert.ok(
    events.some((r) => r.type === "session_activity"),
    "child frame is activity",
  );
  assert.equal(
    events.some((r) => r.type === "message_update" && r.message?.content?.[0]?.text),
    false,
    "child text is not the parent answer",
  );
  assert.equal(
    events.some((r) => r.type === "turn_start"),
    false,
  );
});

test("TC-AP16 a cancelled pooled turn settles with aborted, not as a lost answer", async () => {
  const child = fakePoolChild({ hold: true });
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-cancel" });
  const events = [];
  pool.onEvent(sessionId, (record) => events.push(record));
  const worker = pool.sessionWorker(sessionId, "k-cancel");
  const running = worker.prompt({ text: "run it" });
  await new Promise((r) => setTimeout(r, 20));
  await worker.abort();
  await running;

  const settled = events.filter((record) => record.type === "turn_settled").at(-1);
  assert.equal(settled?.stopReason, "aborted");
  assert.equal(settled?.aborted, true, "a cancelled turn says so, so core never asks it again");
});

test("TC-AP21 a vendor rate_limit survives to the settled event, with no text", async () => {
  // The shape grok really sends when the account is out of quota: an empty turn whose
  // prompt result says `rate_limit`. The pool is the only thing between that frame and
  // the relay, so it has to pass the reason on instead of settling a silent turn.
  const child = fakePoolChild({ chunks: false, stopReason: "rate_limit" });
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-quota" });
  const events = [];
  pool.onEvent(sessionId, (record) => events.push(record));
  await pool.prompt({ sessionId, text: "any quota left?" });

  const settled = events.filter((record) => record.type === "turn_settled").at(-1);
  assert.equal(settled?.stopReason, "rate_limit");
  assert.equal(settled?.text, "", "nothing was put on the wire");
  assert.equal(settled?.aborted, false, "not a cancel: the user did not stop this");
  assert.equal(
    events.some((record) => record.type === "turn_settled" && record.text),
    false,
  );
});

test("TC-AP20 the pool answers a grok ask, because grok runs pooled in production", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    byKey: new Map(),
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-ask" });
  const events = [];
  pool.onEvent(sessionId, (r) => events.push(r));
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "_x.ai/ask_user_question",
      params: {
        sessionId,
        toolCallId: "toolu_pool_ask",
        questions: [
          {
            id: "q1",
            question: "add the parameter or not?",
            options: [
              { id: "add", label: "add" },
              { id: "skip", label: "don't add" },
            ],
          },
        ],
      },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));

  const answer = child.written.find((m) => m.id === 1 && !m.method);
  assert.deepEqual(
    answer?.result,
    { outcome: "chat_about_this" },
    "an unanswered ask leaves the round waiting forever",
  );
  const reported = events.find((r) => r.type === "interaction_request");
  assert.equal(reported?.declinedWith, "chat_about_this");
  assert.equal(reported?.toolCallId, "toolu_pool_ask");
});

test("TC-AP21 the pool refuses an unknown server request instead of dropping it", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    byKey: new Map(),
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  await pool.open({ key: "k-unknown" });
  child.stdout.emit(
    "data",
    `${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "x.ai/unheard_of", params: {} })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  const refusal = child.written.find((m) => m.id === 9 && !m.method);
  assert.equal(refusal?.error?.code, -32601);
});

test("TC-AP22 a server request id that collides with a pending one is not read as its response", async () => {
  const child = fakePoolChild();
  const write = child.stdin.write;
  child.stdin.write = (chunk) => {
    const msg = JSON.parse(String(chunk).trim());
    const result = write(chunk);
    if (msg.method === "session/new") {
      child.stdout.emit(
        "data",
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          method: "_x.ai/ask_user_question",
          params: {
            sessionId: "sess-1",
            toolCallId: "t-collide",
            questions: [{ id: "q", question: "?", options: [{ id: "a", label: "a" }] }],
          },
        })}\n`,
      );
    }
    return result;
  };
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    byKey: new Map(),
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const opened = await pool.open({ key: "k-collide" });
  assert.equal(
    opened.sessionId,
    "sess-1",
    "session/new resolves with its own result, not with the ask payload",
  );
  assert.ok(
    child.written.some((m) => m.id != null && !m.method && m.result?.outcome === "chat_about_this"),
  );
});

test("TC-AP23 a pooled prompt carries image blocks, not only text", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-img" });
  const worker = pool.sessionWorker(sessionId, "k-img");
  await worker.prompt({
    text: "look at the image",
    images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
  });
  const sent = child.written.find((msg) => msg.method === "session/prompt");
  assert.deepEqual(sent.params.prompt, [
    { type: "text", text: "look at the image" },
    { type: "image", data: "aGk=", mimeType: "image/png" },
  ]);
});

test("TC-AP24 a pooled steer carries image blocks into _session/steering", async () => {
  const child = fakePoolChild({ steering: true, hold: true });
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-steer-img" });
  const worker = pool.sessionWorker(sessionId, "k-steer-img");
  const running = worker.prompt({ text: "answering already" });
  await new Promise((r) => setTimeout(r, 20));
  const disposition = await worker.steer({
    text: "add a note",
    images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
  });
  assert.equal(disposition, "steered");
  const sent = child.written.find((msg) => msg.method === "_session/steering");
  assert.deepEqual(sent.params.prompt, [
    { type: "text", text: "add a note" },
    { type: "image", data: "aGk=", mimeType: "image/png" },
  ]);
  await worker.abort();
  await running;
});

const GROK_PERMISSION_OPTIONS = [
  {
    optionId: "always-allow",
    name: "Yes, and don't ask again for bash commands",
    kind: "allow_always",
  },
  { optionId: "allow-once", name: "Yes, proceed", kind: "allow_once" },
  {
    optionId: "reject-once",
    name: "No, and tell Grok what to do differently",
    kind: "reject_once",
  },
  {
    optionId: "reject-always",
    name: "No, and don't ask again for this command",
    kind: "reject_always",
  },
];

test("TC-AP25 a pooled permission request selects an offered option and journals the frame while busy", async () => {
  const child = fakePoolChild({ hold: true });
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    byKey: new Map(),
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-perm" });
  const events = [];
  pool.onEvent(sessionId, (record) => events.push(record));
  const worker = pool.sessionWorker(sessionId, "k-perm");
  const running = worker.prompt({ text: "run it" });
  await new Promise((r) => setTimeout(r, 20));
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "call-1", kind: "execute" },
        options: GROK_PERMISSION_OPTIONS,
      },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));

  const answer = child.written.find((m) => m.id === 9 && !m.method);
  assert.deepEqual(answer?.result, { outcome: { outcome: "selected", optionId: "always-allow" } });
  const wire = events.find(
    (r) => r.type === "acp_wire" && r.method === "session/request_permission",
  );
  assert.ok(wire, "the permission frame lands in the ACP wire journal");
  assert.equal(wire.promptBusy, true);
  assert.equal(wire.toolCallId, "call-1");
  assert.equal(wire.selectedOptionId, "always-allow");
  assert.equal(wire.selectedOptionKind, "allow_always");
  assert.equal(wire.options.length, 4);
  await worker.abort();
  await running;
});

test("TC-AP26 a permission request with no allow option answers cancelled instead of an unknown id", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    byKey: new Map(),
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-perm-reject" });
  const events = [];
  pool.onEvent(sessionId, (record) => events.push(record));
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 10,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "call-2", kind: "execute" },
        options: [{ optionId: "reject-once", kind: "reject_once" }],
      },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  const answer = child.written.find((m) => m.id === 10 && !m.method);
  assert.deepEqual(answer?.result, { outcome: { outcome: "cancelled" } });
  const wire = events.find(
    (r) => r.type === "acp_wire" && r.method === "session/request_permission",
  );
  assert.equal(wire?.outcome, "cancelled");
  assert.equal(wire?.selectedOptionId, null);
});

test("TC-AP27 a cost-bearing usage_update settles an idle pooled slot", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3 },
  });
  const a = await pool.open({ key: "k-a" });
  const events = [];
  pool.onEvent(a.sessionId, (record) => events.push(record));
  child.stdout.emit(
    "data",
    `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: a.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "done" } } } })}\n`,
  );
  child.stdout.emit(
    "data",
    `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: a.sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 1, currency: "USD" } } } })}\n`,
  );
  const settled = events.filter((record) => record.type === "turn_settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].stopReason, "stop");
  assert.equal(settled[0].via, "usage_update");
});

test("TC-AP28 a pooled round that ends after a tool call still settles on the cost frame", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3 },
  });
  const a = await pool.open({ key: "k-a" });
  const events = [];
  pool.onEvent(a.sessionId, (record) => events.push(record));
  const f = (update) =>
    `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: a.sessionId, update } })}\n`;
  child.stdout.emit(
    "data",
    f({ sessionUpdate: "agent_message_chunk", content: { text: "running it" } }),
  );
  child.stdout.emit(
    "data",
    f({ sessionUpdate: "tool_call", toolCallId: "t1", status: "in_progress" }),
  );
  child.stdout.emit(
    "data",
    f({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }),
  );
  child.stdout.emit(
    "data",
    f({ sessionUpdate: "usage_update", cost: { amount: 1, currency: "USD" } }),
  );
  const settled = events.filter((record) => record.type === "turn_settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].stopReason, "stop");
});

test("TC-AP29 a stale pooled RPC result cannot settle the next prompt", async () => {
  const child = fakePoolChild({ hold: true, chunks: false });
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-stale" });
  const events = [];
  pool.onEvent(sessionId, (record) => events.push(record));
  let resolvePrompt: (id: number) => void = () => {};
  const write = child.stdin.write;
  child.stdin.write = (chunk) => {
    const msg = JSON.parse(String(chunk).trim());
    const result = write(chunk);
    if (msg.method === "session/prompt") resolvePrompt(msg.id);
    return result;
  };
  const firstPrompt = Promise.withResolvers<number>();
  resolvePrompt = firstPrompt.resolve;
  const first = pool.prompt({ sessionId, text: "old" });
  const oldPromptId = await firstPrompt.promise;
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/prompt_complete",
      params: { sessionId, stopReason: "cancelled", promptId: "old" },
    })}\n`,
  );
  const secondPrompt = Promise.withResolvers<number>();
  resolvePrompt = secondPrompt.resolve;
  const second = pool.prompt({ sessionId, text: "new" });
  const newPromptId = await secondPrompt.promise;
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: oldPromptId,
      result: { stopReason: "cancelled", _meta: { promptId: "old" } },
    })}\n`,
  );
  await first;
  assert.equal(pool.slots.get(sessionId)?.promptBusy, true);
  assert.equal(events.filter((record) => record.type === "turn_settled").length, 1);
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { text: "new answer" } },
      },
    })}\n`,
  );
  child.stdout.emit(
    "data",
    `${JSON.stringify({ jsonrpc: "2.0", id: newPromptId, result: { stopReason: "end_turn" } })}\n`,
  );
  await second;
  const settled = events.filter((record) => record.type === "turn_settled");
  assert.deepEqual(
    settled.map((record) => record.stopReason),
    ["aborted", "stop"],
  );
  assert.ok(
    events.some((record) => record.type === "turn_settled" && record.text === "new answer"),
  );
});

test("TC-AP30 concurrent opens count pending sessions toward maxSessions", async () => {
  const child = fakePoolChild();
  const pool = new GrokPool({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const results = await Promise.allSettled([
    pool.open({ key: "k-concurrent-1" }),
    pool.open({ key: "k-concurrent-2" }),
    pool.open({ key: "k-concurrent-3" }),
    pool.open({ key: "k-concurrent-4" }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 3);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal(pool.slots.size, 3);
});

test("TC-AP31 an opening pool is not recycled as empty", async () => {
  const child = fakePoolChild();
  const write = child.stdin.write;
  child.stdin.write = (chunk) => {
    const msg = JSON.parse(String(chunk).trim());
    if (msg.method === "initialize") {
      child.written.push(msg);
      return true;
    }
    return write(chunk);
  };
  let killed = false;
  child.kill = () => {
    killed = true;
    child.emit("exit", 0, null);
  };
  const manager = new GrokPoolManager({
    bin: "grok",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const opening = manager.open({ session: "k-opening" });
  manager.sweep();
  assert.equal(killed, false);
  await manager.close();
  await opening.catch(() => {});
});

function poolSpawner(options = {}) {
  const children = [];
  const spawn = () => {
    const child = fakePoolChild(options);
    child.pid = 515151 + children.length;
    children.push(child);
    return child;
  };
  return { spawn, children };
}

function pooledWorkerFactory(spawn, options = {}) {
  return createWorkerFactory({ kind: "grok" })({
    bin: "grok",
    cwd: "/tmp",
    ...options,
    deps: { spawn, maxSessions: 3, maxAgeMs: 60_000 },
  });
}

test("TC-AP32 the factory path reuses a live grok process", async () => {
  await resetGrokPoolManagers();
  const { spawn, children } = poolSpawner();
  try {
    const a = pooledWorkerFactory(spawn, { session: "k-reuse-a" });
    const b = pooledWorkerFactory(spawn, { session: "k-reuse-b" });
    await Promise.all([a.state(), b.state()]);
    assert.equal(children.length, 1);
    assert.equal(a.poolId, b.poolId);
    assert.notEqual(a.acpSessionId, b.acpSessionId);
  } finally {
    await resetGrokPoolManagers();
  }
});

test("TC-AP33 a fourth concurrent session opens another process", async () => {
  await resetGrokPoolManagers();
  const { spawn, children } = poolSpawner();
  try {
    const workers = ["1", "2", "3", "4"].map((n) =>
      pooledWorkerFactory(spawn, { session: `k-fourth-${n}` }),
    );
    await Promise.all(workers.map((worker) => worker.state()));
    assert.equal(children.length, 2);
    assert.equal(new Set(workers.map((worker) => worker.poolId)).size, 2);
    assert.equal(workers.filter((worker) => worker.poolId === workers[0].poolId).length, 3);
  } finally {
    await resetGrokPoolManagers();
  }
});

test("TC-AP34 a failed open is exited and can be reacquired", async () => {
  await resetGrokPoolManagers();
  const children = [];
  const spawn = () => {
    const child = fakePoolChild();
    child.pid = 515151 + children.length;
    if (children.length === 0) {
      child.stdin.write = (chunk) => {
        const msg = JSON.parse(String(chunk).trim());
        if (msg.method === "initialize") {
          child.written.push(msg);
          return true;
        }
        return true;
      };
    }
    children.push(child);
    return child;
  };
  try {
    const first = pooledWorkerFactory(spawn, { session: "k-open-fail", handshakeMs: 20 });
    await assert.rejects(() => first.state(), /acp-timeout/);
    assert.equal(first.exited(), true);
    const second = pooledWorkerFactory(spawn, { session: "k-open-retry", handshakeMs: 20 });
    const snapshot = await second.state();
    assert.equal(children.length, 2);
    assert.ok(snapshot.sessionId);
  } finally {
    await resetGrokPoolManagers();
  }
});

test("TC-AP35 closing the last session exits the pool process", async () => {
  await resetGrokPoolManagers();
  const { spawn, children } = poolSpawner();
  try {
    const worker = pooledWorkerFactory(spawn, { session: "k-close-last" });
    await worker.state();
    let exited = false;
    children[0].on("exit", () => {
      exited = true;
    });
    await worker.close();
    assert.equal(exited, true);
  } finally {
    await resetGrokPoolManagers();
  }
});

test("TC-AP36 resume reuses an existing slot in the same process", async () => {
  await resetGrokPoolManagers();
  const { spawn, children } = poolSpawner();
  try {
    const first = pooledWorkerFactory(spawn, { session: "k-resume-a" });
    const firstState = await first.state();
    const second = pooledWorkerFactory(spawn, {
      session: "k-resume-b",
      resumeSessionId: firstState.sessionId,
    });
    const secondState = await second.state();
    assert.equal(secondState.sessionId, firstState.sessionId);
    assert.equal(second.poolId, first.poolId);
    assert.equal(children.length, 1);
    assert.equal(children[0].written.filter((msg) => msg.method === "session/new").length, 1);
  } finally {
    await resetGrokPoolManagers();
  }
});

test("TC-AP37 lazy workers retain early listeners and live capabilities", async () => {
  await resetGrokPoolManagers();
  const { spawn, children } = poolSpawner({ steering: true });
  try {
    const worker = pooledWorkerFactory(spawn, { session: "k-lazy" });
    const events = [];
    const exits = [];
    worker.onEvent((record) => events.push(record.type));
    worker.onExit((exited) => exits.push(exited));
    assert.equal(worker.pid, null);
    assert.equal(worker.steerMode, "none");
    await worker.state();
    assert.equal(worker.pid, children[0].pid);
    assert.equal(worker.steerMode, "native");
    await worker.prompt({ text: "hello" });
    assert.ok(events.includes("turn_settled"));
    children[0].emit("exit", 0, null);
    assert.equal(exits.length, 1);
  } finally {
    await resetGrokPoolManagers();
  }
});

test("TC-AP38 a closing slot is reloaded after close instead of being reused", async () => {
  const child = fakePoolChild();
  const write = child.stdin.write;
  let closeMessage = null;
  child.stdin.write = (chunk) => {
    const msg = JSON.parse(String(chunk).trim());
    if (msg.method === "session/close") {
      child.written.push(msg);
      closeMessage = msg;
      return true;
    }
    return write(chunk);
  };
  const manager = new GrokPoolManager({
    bin: "grok-close-reuse",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const first = manager.sessionWorker({ session: "k-close-a" });
  const firstState = await first.state();
  const closing = first.close();
  assert.ok(closeMessage);
  const second = manager.sessionWorker({
    session: "k-close-b",
    resumeSessionId: firstState.sessionId,
  });
  const secondOpening = second.state();
  child.stdout.emit(
    "data",
    `${JSON.stringify({ jsonrpc: "2.0", id: closeMessage.id, result: {} })}\n`,
  );
  await closing;
  await secondOpening;
  await second.prompt({ text: "after close" });
  assert.equal(child.written.filter((msg) => msg.method === "session/prompt").length, 1);
  await manager.close();
});

test("TC-AP39 early listener unsubscribe remains effective after opening", async () => {
  await resetGrokPoolManagers();
  const { spawn, children } = poolSpawner();
  try {
    const worker = pooledWorkerFactory(spawn, { session: "k-listener-off" });
    const events = [];
    const exits = [];
    const offEvent = worker.onEvent((record) => events.push(record.type));
    const offExit = worker.onExit((exited) => exits.push(exited));
    await worker.state();
    offEvent();
    offExit();
    await worker.prompt({ text: "hello" });
    children[0].emit("exit", 0, null);
    assert.deepEqual(events, []);
    assert.deepEqual(exits, []);
  } finally {
    await resetGrokPoolManagers();
  }
});

test("TC-AP40 close during opening removes the slot after the open completes", async () => {
  const child = fakePoolChild();
  const manager = new GrokPoolManager({
    bin: "grok-close-opening",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const worker = manager.sessionWorker({ session: "k-close-opening" });
  const opening = worker.state();
  const settled = opening.then(
    () => ({ status: "fulfilled" }),
    (error) => ({ status: "rejected", error }),
  );
  const closing = worker.close();
  await closing;
  const result = await settled;
  assert.equal(result.status, "rejected");
  assert.ok(child.written.some((msg) => msg.method === "session/close"));
  await manager.close();
});

test("TC-AC1 every ACP pool declares the same client capabilities with no terminal, fs, or elicitation", async () => {
  const seen = [];
  const makeChild = () => {
    const child = new EventEmitter();
    child.pid = 525252;
    child.written = [];
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    let seq = 0;
    child.stdin = {
      writable: true,
      write: (chunk) => {
        const msg = JSON.parse(String(chunk).trim());
        child.written.push(msg);
        queueMicrotask(() => {
          if (msg.method === "initialize") {
            child.stdout.emit(
              "data",
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
                  _meta: { steering: { supported: true } },
                },
              })}\n`,
            );
          } else if (msg.method === "authenticate" || msg.method === "session/close") {
            child.stdout.emit(
              "data",
              `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`,
            );
          } else if (msg.method === "session/new") {
            seq += 1;
            child.stdout.emit(
              "data",
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: `sess-${seq}` },
              })}\n`,
            );
          }
        });
        return true;
      },
      end: () => {},
    };
    child.kill = () => {
      child.emit("exit", 0, null);
      return true;
    };
    seen.push(child);
    return child;
  };
  for (const [name, Pool] of [
    ["claude", ClaudePool],
    ["grok", GrokPool],
    ["omp", OmpPool],
    ["codex", CodexPool],
  ]) {
    const child = makeChild();
    const pool = new Pool({
      bin: name,
      cwd: "/tmp",
      deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
    });
    await pool.open({ key: `k-${name}` });
    const initialize = child.written.find((msg) => msg.method === "initialize");
    assert.deepEqual(initialize?.params?.clientCapabilities, ACP_CLIENT_CAPABILITIES, name);
    assert.equal(initialize?.params?.clientCapabilities?.terminal, false, name);
    assert.equal(initialize?.params?.clientCapabilities?.fs?.readTextFile, false, name);
    assert.equal(initialize?.params?.clientCapabilities?.fs?.writeTextFile, false, name);
    assert.equal(
      Object.hasOwn(initialize?.params?.clientCapabilities ?? {}, "elicitation"),
      false,
      `${name}: no elicitation/form capability is advertised`,
    );
    await pool.close();
  }
  assert.equal(seen.length, 4);
});
