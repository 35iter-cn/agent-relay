import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  CodexPool,
  resetCodexPoolManagers,
  createCodexPooledWorker,
} from "../src/adapters/workers/codex.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";
import { workerKindFromBin } from "../src/application/contracts/workers.ts";
import { ACP_CLIENT_CAPABILITIES } from "../src/adapters/workers/acp-pool.ts";

function fakeCodexChild({ stopReason = "end_turn", hold = false } = {}) {
  const child = new EventEmitter();
  child.pid = 717171;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  let seq = 0;
  const emit = (payload) => child.stdout.emit("data", `${JSON.stringify(payload)}\n`);
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const msg = JSON.parse(String(chunk).trim());
      child.written.push(msg);
      const msgId = msg.id;
      queueMicrotask(() => {
        if (msg.method === "initialize") {
          emit({
            jsonrpc: "2.0",
            id: msgId,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
              _meta: { steering: { supported: true } },
            },
          });
        } else if (msg.method === "session/new") {
          seq += 1;
          emit({ jsonrpc: "2.0", id: msgId, result: { sessionId: `codex-sess-${seq}` } });
        } else if (msg.method === "session/load") {
          emit({
            jsonrpc: "2.0",
            id: msgId,
            result: { sessionId: msg.params?.sessionId ?? "codex-sess-loaded" },
          });
        } else if (msg.method === "session/prompt") {
          const sid = msg.params.sessionId;
          if (hold) {
            child.heldPromptId = msg.id;
            return;
          }
          emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "thinking" },
              },
            },
          });
          emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `hi-${sid}` },
              },
            },
          });
          emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-1",
                title: "pwd",
                kind: "execute",
                status: "in_progress",
                rawInput: { command: "pwd" },
              },
            },
          });
          emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "call-1",
                status: "completed",
              },
            },
          });
          emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `done-${sid}` },
              },
            },
          });
          emit({ jsonrpc: "2.0", id: msgId, result: { stopReason } });
        } else if (msg.method === "_session/steering") {
          emit({ jsonrpc: "2.0", id: msgId, result: { outcome: "injected" } });
        } else if (msg.method === "session/close") {
          emit({ jsonrpc: "2.0", id: msgId, result: {} });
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
  child.emitLine = emit;
  return child;
}

test("TC-CX1 workerKindFromBin maps codex binaries and factory returns a pooled worker", () => {
  assert.equal(workerKindFromBin("codex"), "codex");
  assert.equal(workerKindFromBin("codex-acp"), "codex");
  assert.equal(workerKindFromBin("/home/tester/.local/bin/codex-strata-acp"), "codex");
  assert.equal(workerKindFromBin("pi"), "pi");
  assert.equal(typeof createWorkerFactory({ kind: "codex" }), "function");
});

test("TC-CX2 codex ACP pool handshakes, sends full-access mode, prompts, steers and settles", async () => {
  await resetCodexPoolManagers();
  const child = fakeCodexChild();
  let captured = null;
  const pool = new CodexPool({
    bin: "codex-acp",
    cwd: "/tmp",
    env: {
      HOME: "/home/test",
      AGENT_RELAY_CONFIG_DIR: "/tmp/cfg",
      AGENT_RELAY_CONVERSATION_ID: "1106",
      AGENT_RELAY_LOOP_ROUND_ID: "24",
      AGENT_RELAY_BOT: "codex",
      AGENT_RELAY_CHANNEL: "D1",
      AGENT_RELAY_THREAD: "1798780133.723229",
      AGENT_RELAY_SELF_CHAIN: "1",
      AGENT_RELAY_PLATFORM: "slack",
      AGENT_RELAY_KEY: "legacy",
    },
    deps: {
      spawn: (bin, args, opts) => {
        captured = { bin, args, env: opts.env };
        return child;
      },
      maxSessions: 3,
      maxAgeMs: 60_000,
    },
  });
  const opened = await pool.open({ key: "k-codex" });
  assert.equal(captured.bin, "codex-acp");
  assert.deepEqual(captured.args, []);
  assert.equal(captured.env.HOME, "/home/test");
  assert.equal(captured.env.AGENT_RELAY_CONFIG_DIR, "/tmp/cfg");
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
    assert.equal(captured.env[name], undefined, `${name} stripped from the codex pool`);
  const initialize = child.written.find((m) => m.method === "initialize");
  assert.deepEqual(initialize?.params?.clientCapabilities, ACP_CLIENT_CAPABILITIES);
  assert.equal(initialize?.params?.clientCapabilities?.terminal, false);
  assert.equal(initialize?.params?.clientCapabilities?.fs?.readTextFile, false);
  assert.equal(Object.hasOwn(initialize?.params?.clientCapabilities ?? {}, "elicitation"), false);
  const newSession = child.written.find((m) => m.method === "session/new");
  assert.deepEqual(newSession?.params, {
    cwd: "/tmp",
    mcpServers: [],
    configOptions: [{ configId: "mode", type: "id", value: "agent-full-access" }],
  });
  const events = [];
  pool.onEvent(opened.sessionId, (record) => events.push(record));
  const worker = pool.sessionWorker(opened.sessionId, "k-codex");
  await worker.prompt({ text: "hello" });
  const settled = events.filter((record) => record.type === "turn_settled").at(-1);
  assert.equal(settled?.text, `done-${opened.sessionId}`);
  assert.equal(settled?.stopReason, "stop");
  assert.ok(events.some((record) => record.type === "session_activity"));
  assert.ok(events.some((record) => record.type === "tool_execution_start"));
  assert.ok(events.some((record) => record.type === "tool_execution_end"));
  assert.equal(worker.steerMode, "native");
  await pool.close();
});

test("TC-CX5 codex pool steers a busy turn through _session/steering", async () => {
  await resetCodexPoolManagers();
  const child = fakeCodexChild({ hold: true });
  const pool = new CodexPool({
    bin: "codex-acp",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-steer" });
  const worker = pool.sessionWorker(sessionId, "k-steer");
  const prompt = worker.prompt({ text: "start" });
  while (!child.written.some((m) => m.method === "session/prompt")) await Promise.resolve();
  const outcome = await worker.steer({ text: "more" });
  assert.equal(outcome, "steered");
  assert.ok(
    child.written.some(
      (m) =>
        m.method === "_session/steering" &&
        m.params?.sessionId === sessionId &&
        m.params?.prompt?.[0]?.text === "more",
    ),
  );
  child.emitLine({
    jsonrpc: "2.0",
    id: child.heldPromptId,
    result: { stopReason: "end_turn" },
  });
  await prompt;
  await pool.close();
});

test("TC-CX3 codex stopReason maps max_tokens to length and cancelled to aborted", async () => {
  for (const [stopReason, expected, aborted] of [
    ["max_tokens", "length", false],
    ["cancelled", "aborted", true],
  ]) {
    await resetCodexPoolManagers();
    const child = fakeCodexChild({ stopReason });
    const pool = new CodexPool({
      bin: "codex-acp",
      cwd: "/tmp",
      deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
    });
    const { sessionId } = await pool.open({ key: `k-${stopReason}` });
    const events = [];
    pool.onEvent(sessionId, (record) => events.push(record));
    const worker = pool.sessionWorker(sessionId, `k-${stopReason}`);
    await worker.prompt({ text: "go" });
    const settled = events.filter((record) => record.type === "turn_settled").at(-1);
    assert.equal(settled?.stopReason, expected, stopReason);
    assert.equal(settled?.aborted, aborted, stopReason);
    await pool.close();
  }
});

test("TC-CX4 codex pool closes one slot, resumes by session/load, and lazy factory exposes ids", async () => {
  await resetCodexPoolManagers();
  const child = fakeCodexChild();
  const pool = new CodexPool({
    bin: "codex-acp",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const a = await pool.open({ key: "k-a", resumeSessionId: "codex-sess-old" });
  const b = await pool.open({ key: "k-b" });
  assert.equal(a.sessionId, "codex-sess-old");
  assert.ok(
    child.written.some(
      (m) => m.method === "session/load" && m.params?.sessionId === "codex-sess-old",
    ),
  );
  await pool.closeSession(a.sessionId);
  assert.equal(pool.slots.has(a.sessionId), false);
  assert.equal(pool.slots.has(b.sessionId), true);
  assert.equal(pool.exited(), false);
  await pool.close();

  await resetCodexPoolManagers();
  const workerChild = fakeCodexChild();
  const worker = createCodexPooledWorker({
    bin: "codex-acp",
    session: "k-factory",
    cwd: "/tmp",
    deps: { spawn: () => workerChild, maxSessions: 3, maxAgeMs: 60_000 },
  });
  assert.equal(worker.pid, null);
  const state = await worker.state();
  assert.equal(state.sessionId, "codex-sess-1");
  assert.ok(worker.poolId);
  await worker.close();
});
