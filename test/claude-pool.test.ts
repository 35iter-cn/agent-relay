import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  ClaudePool,
  ClaudePoolManager,
  resetClaudePoolManagers,
} from "../src/adapters/workers/claude.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";

let fakeSessionSeq = 0;

function fakeClaudePoolChild({ hold = false, steering = true, close = true } = {}) {
  const child = new EventEmitter();
  child.pid = 626262;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  const held = new Map();
  const emit = (payload) => child.stdout.emit("data", `${JSON.stringify(payload)}\n`);
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const msg = JSON.parse(String(chunk).trim());
      child.written.push(msg);
      queueMicrotask(() => {
        if (msg.method === "initialize") {
          emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                sessionCapabilities: close ? { close: {} } : {},
              },
              _meta: { steering: { supported: steering } },
            },
          });
        } else if (msg.method === "session/new") {
          const sessionId = `sess-claude-${++fakeSessionSeq}`;
          emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
        } else if (msg.method === "session/load") {
          emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: msg.params?.sessionId ?? `sess-claude-${++fakeSessionSeq}` },
          });
        } else if (msg.method === "session/prompt") {
          const sessionId = msg.params?.sessionId;
          emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `reply:${sessionId}` },
              },
            },
          });
          if (hold) {
            held.set(sessionId, msg.id);
            return;
          }
          emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
          });
        } else if (msg.method === "_session/steering") {
          emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: "injected" },
          });
        } else if (msg.method === "session/close") {
          emit({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
      });
      return true;
    },
    end: () => {},
  };
  child.held = held;
  child.kill = () => child.emit("exit", 0, null);
  child.emitLine = emit;
  return child;
}

test("TC-CP1 two Claude sessions share one pooled process and route by sessionId", async () => {
  await resetClaudePoolManagers();
  const children = [];
  const spawn = () => {
    const child = fakeClaudePoolChild();
    child.pid = 7000 + children.length;
    children.push(child);
    return child;
  };
  try {
    const factory = createWorkerFactory({ kind: "claude" });
    const options = {
      bin: "claude-agent-acp",
      cwd: "/tmp",
      deps: { spawn, maxSessions: 3, maxAgeMs: 60_000 },
    };
    const a = factory({ ...options, session: "slack-a-claude" });
    const b = factory({ ...options, session: "slack-b-claude" });
    const [stateA, stateB] = await Promise.all([a.state(), b.state()]);
    assert.notEqual(stateA.sessionId, stateB.sessionId);
    assert.equal(children.length, 1, "both sessions share one claude-agent-acp process");
    assert.equal(a.poolId, b.poolId);
    assert.equal(a.pid, b.pid);

    const eventsA = [];
    const eventsB = [];
    a.onEvent((record) => eventsA.push(record));
    b.onEvent((record) => eventsB.push(record));
    await Promise.all([a.prompt({ text: "from a" }), b.prompt({ text: "from b" })]);
    assert.ok(eventsA.some((record) => record.type === "agent_settled"));
    assert.ok(eventsB.some((record) => record.type === "agent_settled"));
    assert.ok(
      eventsA.every(
        (record) =>
          record.type !== "message_update" ||
          record.message?.content?.[0]?.text?.includes(stateA.sessionId),
      ),
      "A receives only A's session updates",
    );
    assert.ok(
      eventsB.every(
        (record) =>
          record.type !== "message_update" ||
          record.message?.content?.[0]?.text?.includes(stateB.sessionId),
      ),
      "B receives only B's session updates",
    );
    const prompts = children[0].written.filter((msg) => msg.method === "session/prompt");
    assert.deepEqual(
      prompts.map((msg) => msg.params.sessionId),
      [stateA.sessionId, stateB.sessionId],
    );
  } finally {
    await resetClaudePoolManagers();
    await resetClaudePoolManagers();
  }
});

test("TC-CP2 maxSessions full opens a second claude process for the next session", async () => {
  const children = [];
  const spawn = () => {
    const child = fakeClaudePoolChild();
    child.pid = 7100 + children.length;
    children.push(child);
    return child;
  };
  const manager = new ClaudePoolManager({
    bin: "claude-agent-acp-max1",
    cwd: "/tmp",
    deps: { spawn, maxSessions: 1, maxAgeMs: 60_000 },
  });
  try {
    const first = manager.sessionWorker({ session: "k-a" });
    const second = manager.sessionWorker({ session: "k-b" });
    const firstState = await first.state();
    const secondState = await second.state();
    assert.notEqual(firstState.sessionId, secondState.sessionId);
    assert.equal(children.length, 2, "a full pool refuses another session on the same process");
    assert.notEqual(first.poolId, second.poolId);
  } finally {
    await manager.close();
  }
});

test("TC-CP3 closeSession sends session/close and clears the claude slot", async () => {
  const child = fakeClaudePoolChild();
  const pool = new ClaudePool({
    bin: "claude-agent-acp-close",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-close" });
  assert.equal(pool.slots.size, 1);
  const closed = await pool.closeSession(sessionId);
  assert.deepEqual(closed, { sessionId, closed: true, supported: true });
  assert.equal(pool.slots.size, 0);
  assert.ok(
    child.written.some(
      (msg) => msg.method === "session/close" && msg.params?.sessionId === sessionId,
    ),
  );
  await pool.close();
});

test("TC-CP4 pooled claude advertises native steering and injects during a running turn", async () => {
  const child = fakeClaudePoolChild({ hold: true, steering: true });
  const pool = new ClaudePool({
    bin: "claude-agent-acp-steer",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-steer" });
  const worker = pool.sessionWorker(sessionId);
  assert.equal(worker.steerMode, "native");
  const pending = worker.prompt({ text: "long task" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const outcome = await worker.steer({ text: "interject" });
  assert.equal(outcome, "steered");
  const steer = child.written.find((msg) => msg.method === "_session/steering");
  assert.equal(steer.params.sessionId, sessionId);
  assert.match(JSON.stringify(steer.params.prompt), /interject/);
  const heldPromptId = child.held.get(sessionId);
  child.emitLine({ jsonrpc: "2.0", id: heldPromptId, result: { stopReason: "end_turn" } });
  await pending;
  await pool.close();
});

test("TC-CP5 a resumed claude session id reuses the live slot on the same pool", async () => {
  const child = fakeClaudePoolChild();
  const pool = new ClaudePool({
    bin: "claude-agent-acp-resume",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const first = await pool.open({ key: "k-resume" });
  const second = await pool.open({ resumeSessionId: first.sessionId, key: "k-resume" });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.poolId, first.poolId);
  assert.equal(pool.slots.size, 1);
  assert.equal(child.written.filter((msg) => msg.method === "session/load").length, 0);
  await pool.close();
});

test("TC-CP7 an unmapped wire frame is not attributed to another session", async () => {
  const child = fakeClaudePoolChild();
  const pool = new ClaudePool({
    bin: "claude-agent-acp-unmapped",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const a = await pool.open({ key: "k-a" });
  const b = await pool.open({ key: "k-b" });
  const eventsA = [];
  const eventsB = [];
  const wa = pool.sessionWorker(a.sessionId);
  const wb = pool.sessionWorker(b.sessionId);
  wa.onEvent((record) => eventsA.push(record));
  wb.onEvent((record) => eventsB.push(record));
  child.emitLine({
    jsonrpc: "2.0",
    method: "session/prompt_complete",
    params: {},
  });
  assert.deepEqual(
    [...eventsA, ...eventsB].filter((record) => record.type === "acp_wire"),
    [],
    "a frame without a sessionId must not land on the first session",
  );
  await pool.close();
});

test("TC-CP6 close during claude opening closes the slot after open completes", async () => {
  const child = fakeClaudePoolChild();
  const manager = new ClaudePoolManager({
    bin: "claude-agent-acp-close-opening",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const worker = manager.sessionWorker({ session: "k-close-opening" });
  const opening = worker.state();
  const settled = opening.then(
    () => ({ status: "fulfilled" }),
    (error) => ({ status: "rejected", error }),
  );
  await worker.close();
  const result = await settled;
  assert.equal(result.status, "rejected");
  assert.ok(child.written.some((msg) => msg.method === "session/close"));
  await manager.close();
});
