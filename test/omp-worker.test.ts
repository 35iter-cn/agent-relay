import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createOmpWorker } from "../src/adapters/workers/omp.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";
import { workerKindFromBin } from "../src/application/contracts/workers.ts";

function fakeOmpChild() {
  const child = new EventEmitter();
  child.pid = 515151;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.spawnArgs = null;
  child.written = [];
  let sessionFile = "/tmp/omp-sessions/fresh.jsonl";
  let sessionId = "omp-fresh";
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const msg = JSON.parse(String(chunk).trim());
      child.written.push(msg);
      queueMicrotask(() => {
        if (msg.type === "get_state") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId, sessionFile, isStreaming: false, messageCount: 0 } })}\n`,
          );
        } else if (msg.type === "switch_session") {
          sessionFile = msg.sessionPath ?? sessionFile;
          sessionId = "omp-switched";
          child.stdout.emit(
            "data",
            `${JSON.stringify({ id: msg.id, type: "response", command: "switch_session", success: true, data: { sessionFile } })}\n`,
          );
        } else if (msg.type === "prompt") {
          child.stdout.emit("data", `${JSON.stringify({ type: "turn_start" })}\n`);
          child.stdout.emit(
            "data",
            `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "omp-ok" }], stopReason: "stop" } })}\n`,
          );
          child.stdout.emit("data", `${JSON.stringify({ type: "turn_end" })}\n`);
          child.stdout.emit("data", `${JSON.stringify({ type: "agent_settled" })}\n`);
          child.stdout.emit(
            "data",
            `${JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } })}\n`,
          );
        } else if (msg.type === "abort") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ id: msg.id, type: "response", command: "abort", success: true, data: {} })}\n`,
          );
        }
      });
      return true;
    },
    end: () => {},
  };
  child.kill = () => child.emit("exit", 0, null);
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

test("TC-OO2 omp spawn args are mode rpc without --session-id when the DB has none", async () => {
  const child = fakeOmpChild();
  let captured = null;
  const worker = createOmpWorker({
    bin: "omp",
    session: "slack-1-omp",
    cwd: "/tmp",
    deps: {
      spawn: (bin, args) => {
        captured = { bin, args };
        return child;
      },
    },
  });
  await worker.state();
  assert.equal(captured.bin, "omp");
  assert.deepEqual(captured.args, ["--mode", "rpc", "--auto-approve"]);
  assert.equal(captured.args.includes("--session-id"), false);
  await worker.close();
});

test("TC-OO3 omp resumes with --session-id when the DB already has one", async () => {
  const child = fakeOmpChild();
  let captured = null;
  const worker = createOmpWorker({
    bin: "omp",
    session: "slack-1-omp",
    cwd: "/tmp",
    resumeSessionId: "01a248a3-1c2f-739c-a1f8-ae025e62c078",
    deps: {
      spawn: (bin, args) => {
        captured = { bin, args };
        return child;
      },
    },
  });
  await worker.state();
  assert.deepEqual(captured.args, [
    "--mode",
    "rpc",
    "--auto-approve",
    "--session-id",
    "01a248a3-1c2f-739c-a1f8-ae025e62c078",
  ]);
  assert.equal(
    child.written.some((m) => m.type === "switch_session"),
    false,
    "id resume does not switch by file path",
  );
  await worker.close();
});

test("TC-OO3b omp maps session_settled to agent_settled", async () => {
  const child = fakeOmpChild();
  const events = [];
  const worker = createOmpWorker({
    bin: "omp",
    session: "slack-1-omp",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  worker.onEvent((record) => events.push(record.type));
  await worker.state();
  child.stdout.emit("data", `${JSON.stringify({ type: "session_settled" })}\n`);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(events.includes("agent_settled"));
  assert.equal(events.includes("session_settled"), false);
  await worker.close();
});
