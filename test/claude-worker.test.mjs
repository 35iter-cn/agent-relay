import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createClaudeWorker } from "../src/workers/claude.mjs";
import { createWorkerFactory, workerKindFromBin } from "../src/workers/index.mjs";

function fakeAcpChild() {
  const child = new EventEmitter();
  child.pid = 424243;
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
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (msg.method === "session/new") {
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-claude-1" } })}\n`);
        } else if (msg.method === "session/load") {
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId ?? "sess-loaded" } })}\n`);
        } else if (msg.method === "session/prompt") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello from claude" } } },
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

test("TC-CW1 workerKindFromBin maps claude binaries", () => {
  assert.equal(workerKindFromBin("claude"), "claude");
  assert.equal(workerKindFromBin("claude-agent-acp"), "claude");
  assert.equal(workerKindFromBin("/usr/local/bin/claude-agent-acp"), "claude");
  assert.equal(workerKindFromBin("claude-code-acp"), "claude");
  assert.equal(workerKindFromBin("pi"), "pi");
  assert.equal(typeof createWorkerFactory({ kind: "claude" }), "function");
});

test("TC-CW2 claude ACP worker handshakes, prompts, and emits Pi-shaped settle events", async () => {
  const child = fakeAcpChild();
  const events = [];
  const worker = createClaudeWorker({
    bin: "claude-agent-acp",
    session: "slack-1-claude",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  worker.onEvent((record) => events.push(record.type));
  const state = await worker.state();
  assert.equal(state.sessionId, "sess-claude-1");
  assert.ok(child.written.some((m) => m.method === "initialize"));
  assert.ok(child.written.some((m) => m.method === "session/new"));

  const disposition = await worker.prompt({ text: "hi" });
  assert.equal(disposition, "started");
  assert.ok(events.includes("turn_waiting"), `expected turn_waiting before content, got ${events}`);
  assert.ok(events.includes("turn_start"), `expected turn_start on first content, got ${events}`);
  assert.ok(events.includes("message_end"));
  assert.ok(events.includes("agent_settled"));
  const prompt = child.written.find((m) => m.method === "session/prompt");
  assert.equal(prompt.params.sessionId, "sess-claude-1");
  assert.match(JSON.stringify(prompt.params.prompt), /hi/);

  await worker.abort();
  assert.ok(child.written.some((m) => m.method === "session/cancel" && m.id == null));
});

test("TC-CW3 claude ACP resumes with session/load when resumeSessionId is set", async () => {
  const child = fakeAcpChild();
  const worker = createClaudeWorker({
    bin: "claude-agent-acp",
    session: "slack-1-claude",
    cwd: "/tmp",
    resumeSessionId: "sess-prior",
    deps: { spawn: () => child },
  });
  const state = await worker.state();
  assert.equal(state.sessionId, "sess-prior");
  assert.ok(child.written.some((m) => m.method === "session/load" && m.params?.sessionId === "sess-prior"));
});