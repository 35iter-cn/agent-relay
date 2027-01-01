import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  OmpPool,
  resetOmpPoolManagers,
  createOmpPooledWorker,
} from "../src/adapters/workers/omp-pool.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";
import { workerKindFromBin } from "../src/application/contracts/workers.ts";

function fakeOmpChild({ stopReason = "end_turn", hold = false } = {}) {
  const child = new EventEmitter();
  child.pid = 616161;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  let seq = 0;
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const msg = JSON.parse(String(chunk).trim());
      child.written.push(msg);
      const msgId = msg.id;
      queueMicrotask(() => {
        if (msg.method === "initialize") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msgId,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
                _meta: { steering: { supported: true } },
              },
            })}\n`,
          );
        } else if (msg.method === "session/new") {
          seq += 1;
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: { sessionId: `omp-sess-${seq}` } })}\n`,
          );
        } else if (msg.method === "session/load") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: {} })}\n`,
          );
        } else if (msg.method === "session/prompt") {
          const sid = msg.params.sessionId;
          if (hold) {
            child.heldPromptId = msg.id;
            return;
          }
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
          child.stdout.emit(
            "data",
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msgId,
              result: { stopReason },
            })}\n`,
          );
        } else if (msg.method === "_session/steering") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: { outcome: "injected" } })}\n`,
          );
        } else if (msg.method === "session/close" || msg.method === "session/cancel") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: {} })}\n`,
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
  return child;
}

test("TC-OO1 workerKindFromBin maps omp and opencode", () => {
  assert.equal(workerKindFromBin("omp"), "omp");
  assert.equal(workerKindFromBin("/home/tester/.local/bin/omp"), "omp");
  assert.equal(workerKindFromBin("opencode"), "opencode");
  assert.equal(workerKindFromBin("pi"), "pi");
  assert.equal(typeof createWorkerFactory({ kind: "omp" }), "function");
  assert.equal(typeof createWorkerFactory({ kind: "opencode" }), "function");
});

test("TC-OM1 omp pool spawns ACP with auto-approve and strips per-turn identity env", async () => {
  await resetOmpPoolManagers();
  const child = fakeOmpChild();
  let captured = null;
  const pool = new OmpPool({
    bin: "omp",
    cwd: "/tmp",
    env: {
      HOME: "/home/test",
      PATH: "/bin",
      AGENT_RELAY_PLATFORM: "slack",
      AGENT_RELAY_CONFIG_DIR: "/tmp/cfg",
      AGENT_RELAY_CONVERSATION_ID: "42",
      AGENT_RELAY_LOOP_ROUND_ID: "7",
      AGENT_RELAY_BOT: "omp",
      AGENT_RELAY_CHANNEL: "C1",
      AGENT_RELAY_THREAD: "T1",
      AGENT_RELAY_SELF_CHAIN: "2",
      AGENT_RELAY_KEY: "k",
      PI_SESSION_ID: "should-stay-not-relay",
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
  const opened = await pool.open({ key: "k-omp" });
  assert.equal(captured.bin, "omp");
  assert.deepEqual(captured.args, ["--mode", "acp", "--auto-approve"]);
  const initialize = child.written.find((msg) => msg.method === "initialize");
  assert.equal(
    initialize?.params?.clientCapabilities?.terminal,
    false,
    "omp bash uses its local executor",
  );
  assert.equal(initialize?.params?.clientCapabilities?.fs?.readTextFile, false);
  assert.equal(initialize?.params?.clientCapabilities?.fs?.writeTextFile, false);
  assert.equal(initialize?.params?.clientCapabilities?.elicitation, undefined);
  assert.equal(captured.env.HOME, "/home/test");
  assert.equal(captured.env.AGENT_RELAY_PLATFORM, undefined);
  assert.equal(captured.env.AGENT_RELAY_CONFIG_DIR, "/tmp/cfg");
  for (const name of [
    "AGENT_RELAY_CONVERSATION_ID",
    "AGENT_RELAY_LOOP_ROUND_ID",
    "AGENT_RELAY_BOT",
    "AGENT_RELAY_CHANNEL",
    "AGENT_RELAY_THREAD",
    "AGENT_RELAY_SELF_CHAIN",
    "AGENT_RELAY_KEY",
  ])
    assert.equal(captured.env[name], undefined, `${name} stripped`);
  assert.equal(opened.sessionId, "omp-sess-1");
  await pool.close();
});

test("TC-OM2 two omp sessions share one process, route by sessionId, and steer natively", async () => {
  await resetOmpPoolManagers();
  const child = fakeOmpChild();
  const pool = new OmpPool({
    bin: "omp",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const a = await pool.open({ key: "k-a" });
  const b = await pool.open({ key: "k-b" });
  assert.notEqual(a.sessionId, b.sessionId);
  assert.equal(pool.slots.size, 2);
  const eventsA = [];
  const eventsB = [];
  pool.onEvent(a.sessionId, (record) => eventsA.push(record));
  pool.onEvent(b.sessionId, (record) => eventsB.push(record));
  await pool.prompt({ sessionId: a.sessionId, text: "a" });
  await pool.prompt({ sessionId: b.sessionId, text: "b" });
  assert.equal(
    eventsA.filter((record) => record.type === "turn_settled").at(-1)?.text,
    "hi-omp-sess-1",
  );
  assert.equal(
    eventsB.filter((record) => record.type === "turn_settled").at(-1)?.text,
    "hi-omp-sess-2",
  );
  assert.ok(eventsA.some((record) => record.type === "session_activity"));
  assert.equal(pool.sessionWorker(a.sessionId, "k-a").steerMode, "native");
  await pool.close();
});

test("TC-OM3 omp stopReason maps max_tokens to length and cancelled to aborted", async () => {
  await resetOmpPoolManagers();
  const child = fakeOmpChild({ stopReason: "max_tokens" });
  const pool = new OmpPool({
    bin: "omp",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-stop" });
  const events = [];
  pool.onEvent(sessionId, (record) => events.push(record));
  child.written.length = 0;
  const worker = pool.sessionWorker(sessionId, "k-stop");
  await worker.prompt({ text: "go" });
  const settled = events.filter((record) => record.type === "turn_settled").at(-1);
  assert.equal(settled?.stopReason, "length");
  assert.equal(settled?.aborted, false);
  await pool.close();
});

test("TC-OM4 omp closeSession only closes its slot and session/load resumes by id", async () => {
  await resetOmpPoolManagers();
  const child = fakeOmpChild();
  const pool = new OmpPool({
    bin: "omp",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const a = await pool.open({ key: "k-a", resumeSessionId: "omp-sess-old" });
  const b = await pool.open({ key: "k-b" });
  assert.equal(a.sessionId, "omp-sess-old");
  assert.ok(
    child.written.some((m) => m.method === "session/load" && m.params.sessionId === "omp-sess-old"),
  );
  await pool.closeSession(a.sessionId);
  assert.equal(pool.slots.has(a.sessionId), false);
  assert.equal(pool.slots.has(b.sessionId), true);
  assert.equal(pool.exited(), false);
  await pool.close();
});

test("TC-OM5 factory omp kind returns a lazy pooled worker with poolId and sessionId", async () => {
  await resetOmpPoolManagers();
  const child = fakeOmpChild();
  const worker = createOmpPooledWorker({
    bin: "omp",
    session: "k-factory",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  assert.equal(worker.pid, null);
  const state = await worker.state();
  assert.equal(state.sessionId, "omp-sess-1");
  assert.ok(worker.poolId);
  await worker.close();
});

test("TC-OM6 a pool process exit rejects the running prompt and notifies exit listeners", async () => {
  await resetOmpPoolManagers();
  const child = fakeOmpChild({ hold: true });
  const exits = [];
  const pool = new OmpPool({
    bin: "omp",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  pool.onExit((exit) => exits.push(exit));
  const a = await pool.open({ key: "k-crash-a" });
  const b = await pool.open({ key: "k-crash-b" });
  const prompting = pool.prompt({ sessionId: a.sessionId, text: "work" });
  assert.equal(pool.slots.size, 2);
  child.emit("exit", 1, null);
  await assert.rejects(prompting, /acp-exit 1/);
  assert.equal(pool.exited(), true);
  assert.deepEqual(exits, [{ code: 1, signal: null }]);
  assert.equal(
    pool.slots.has(b.sessionId),
    true,
    "slots stay until the manager discards the dead pool",
  );
  await pool.close();
});

test("TC-OM7 omp cancelled maps to aborted", async () => {
  await resetOmpPoolManagers();
  const child = fakeOmpChild({ stopReason: "cancelled" });
  const pool = new OmpPool({
    bin: "omp",
    cwd: "/tmp",
    deps: { spawn: () => child, maxSessions: 3, maxAgeMs: 60_000 },
  });
  const { sessionId } = await pool.open({ key: "k-cancel" });
  const events = [];
  pool.onEvent(sessionId, (record) => events.push(record));
  await pool.sessionWorker(sessionId, "k-cancel").prompt({ text: "go" });
  const settled = events.filter((record) => record.type === "turn_settled").at(-1);
  assert.equal(settled?.stopReason, "aborted");
  assert.equal(settled?.aborted, true);
  await pool.close();
});
