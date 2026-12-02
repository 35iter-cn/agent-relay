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
  assert.ok(events.includes("message_end"));
  assert.ok(events.includes("agent_settled"));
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
