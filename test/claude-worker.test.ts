import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ClaudePoolManager } from "../src/adapters/workers/claude.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";
import { workerKindFromBin } from "../src/application/contracts/workers.ts";

function newClaudeWorker(options) {
  const manager = new ClaudePoolManager({ ...options, bin: options.bin ?? "claude-agent-acp" });
  return manager.sessionWorker(options);
}

function fakeAcpChild({ holdPrompt = false } = {}) {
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
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })}\n`,
          );
        } else if (msg.method === "session/new") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-claude-1" } })}\n`,
          );
        } else if (msg.method === "session/load") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId ?? "sess-loaded" } })}\n`,
          );
        } else if (msg.method === "session/prompt") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-claude-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "hello from claude" },
                },
              },
            })}\n`,
          );
          if (holdPrompt) {
            child.heldPromptId = msg.id;
            return;
          }
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`,
          );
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
  const worker = newClaudeWorker({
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
  const worker = newClaudeWorker({
    bin: "claude-agent-acp",
    session: "slack-1-claude",
    cwd: "/tmp",
    resumeSessionId: "sess-prior",
    deps: { spawn: () => child },
  });
  const state = await worker.state();
  assert.equal(state.sessionId, "sess-prior");
  assert.ok(
    child.written.some((m) => m.method === "session/load" && m.params?.sessionId === "sess-prior"),
  );
});

const USAGE_WITH_COST = {
  sessionUpdate: "usage_update",
  used: 12677,
  size: 262144,
  cost: { amount: 0.076556, currency: "USD" },
  _meta: { "_claude/origin": { kind: "task-notification" } },
};

function frame(update) {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "sess-claude-1", update },
  })}\n`;
}

test("TC-CW4 a cost-bearing usage_update settles an auto-wake round with its text", async () => {
  const child = fakeAcpChild();
  const events = [];
  const worker = newClaudeWorker({
    bin: "claude-agent-acp",
    session: "slack-1-claude",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  worker.onEvent((record) => events.push(record));
  await worker.state();
  child.stdout.emit(
    "data",
    frame({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sleep done" } }),
  );
  child.stdout.emit("data", frame(USAGE_WITH_COST));
  const settled = events.filter((record) => record.type === "agent_settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].stopReason, "stop");
  const end = events.find((record) => record.type === "message_end");
  assert.equal(end?.message?.content?.[0]?.text, "sleep done");
});

test("TC-CW5 a cost-less usage_update does not settle an auto-wake round", async () => {
  const child = fakeAcpChild();
  const events = [];
  const worker = newClaudeWorker({
    bin: "claude-agent-acp",
    session: "slack-1-claude",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  worker.onEvent((record) => events.push(record));
  await worker.state();
  child.stdout.emit(
    "data",
    frame({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sleep done" } }),
  );
  child.stdout.emit("data", frame({ sessionUpdate: "usage_update", used: 12677, size: 262144 }));
  assert.equal(events.filter((record) => record.type === "agent_settled").length, 0);
});

test("TC-CW6 a cost frame does not double-settle while the relay awaits its own prompt result", async () => {
  const child = fakeAcpChild({ holdPrompt: true });
  const events = [];
  const worker = newClaudeWorker({
    bin: "claude-agent-acp",
    session: "slack-1-claude",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  worker.onEvent((record) => events.push(record));
  await worker.state();
  const pending = worker.prompt({ text: "hi" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  child.stdout.emit("data", frame(USAGE_WITH_COST));
  assert.equal(events.filter((record) => record.type === "agent_settled").length, 0);
  child.stdout.emit(
    "data",
    `${JSON.stringify({ jsonrpc: "2.0", id: child.heldPromptId, result: { stopReason: "end_turn" } })}\n`,
  );
  await pending;
  assert.equal(events.filter((record) => record.type === "agent_settled").length, 1);
});

test("TC-CW7 a cost frame with no text this turn does not settle", async () => {
  const child = fakeAcpChild();
  const events = [];
  const worker = newClaudeWorker({
    bin: "claude-agent-acp",
    session: "slack-1-claude",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  worker.onEvent((record) => events.push(record));
  await worker.state();
  child.stdout.emit("data", frame(USAGE_WITH_COST));
  assert.equal(events.filter((record) => record.type === "agent_settled").length, 0);
});

test("TC-CW8 a round that ends after a tool call still settles on the cost frame", async () => {
  const child = fakeAcpChild();
  const events = [];
  const worker = newClaudeWorker({
    bin: "claude-agent-acp",
    session: "slack-1-claude",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  worker.onEvent((record) => events.push(record));
  await worker.state();
  child.stdout.emit(
    "data",
    frame({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "running it" } }),
  );
  child.stdout.emit(
    "data",
    frame({ sessionUpdate: "tool_call", toolCallId: "t1", status: "in_progress" }),
  );
  child.stdout.emit(
    "data",
    frame({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }),
  );
  child.stdout.emit("data", frame(USAGE_WITH_COST));
  const settled = events.filter((record) => record.type === "agent_settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].stopReason, "stop");
});
