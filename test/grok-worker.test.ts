import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { GrokPoolManager } from "../src/adapters/workers/grok.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";
import { workerKindFromBin } from "../src/application/contracts/workers.ts";

function newGrokWorker(options) {
  const manager = new GrokPoolManager({ ...options, bin: options.bin ?? "grok" });
  return manager.sessionWorker(options);
}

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
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "cached_token" }] } })}\n`,
          );
        } else if (msg.method === "authenticate") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`,
          );
        } else if (msg.method === "session/new") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-grok-1" } })}\n`,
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
                sessionId: "sess-grok-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { text: "hello from grok" },
                },
              },
            })}\n`,
          );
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

test("TC-MB13 workerKindFromBin maps grok binaries", () => {
  assert.equal(workerKindFromBin("grok"), "grok");
  assert.equal(workerKindFromBin("/usr/local/bin/grok"), "grok");
  assert.equal(workerKindFromBin("pi"), "pi");
  assert.equal(typeof createWorkerFactory({ kind: "grok" }), "function");
});

test("TC-MB13b grok ACP worker handshakes, prompts, and emits Pi-shaped settle events", async () => {
  const child = fakeAcpChild();
  const events = [];
  const worker = newGrokWorker({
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
  assert.ok(events.includes("turn_settled"));
  assert.ok(events.indexOf("turn_waiting") < events.indexOf("turn_start"));
  const prompt = child.written.find((m) => m.method === "session/prompt");
  assert.equal(prompt.params.sessionId, "sess-grok-1");
  assert.match(JSON.stringify(prompt.params.prompt), /hi/);

  await worker.abort();
  assert.ok(child.written.some((m) => m.method === "session/cancel" && m.id == null));
});

test("TC-MB53 an ACP prompt carries image content blocks", async () => {
  const child = fakeAcpChild();
  const worker = newGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  await worker.state();
  const images = [{ type: "image", data: "aGk=", mimeType: "image/png", path: "/tmp/relay/a.png" }];
  await worker.prompt({ text: "look at the image", images });
  const prompt = child.written.find((m) => m.method === "session/prompt");
  assert.deepEqual(
    prompt.params.prompt,
    [
      { type: "text", text: "look at the image" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ],
    "the image block reaches the wire; the carrier path stays behind",
  );
});

test("TC-MB13c grok ACP resumes with session/load when resumeSessionId is set", async () => {
  const child = fakeAcpChild();
  const worker = newGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    resumeSessionId: "sess-prior",
    deps: { spawn: () => child },
  });
  const state = await worker.state();
  assert.equal(state.sessionId, "sess-prior");
  assert.ok(
    child.written.some((m) => m.method === "session/load" && m.params?.sessionId === "sess-prior"),
  );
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
        child.stdout.emit(
          "data",
          `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-grok-1", update: frame } })}\n`,
        );
      }
      child.stdout.emit(
        "data",
        `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`,
      );
    });
    return true;
  };
  return child;
}

test("TC-MB13d text before a tool call is dropped; only the closing terminal text reaches Slack", async () => {
  const child = fakeAcpChildWithFrames([
    { sessionUpdate: "agent_thought_chunk", content: { text: "let me think first" } },
    {
      sessionUpdate: "agent_message_chunk",
      content: { text: "let me check the local time first." },
    },
    { sessionUpdate: "tool_call", toolCallId: "c1", title: "date" },
    { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" },
    { sessionUpdate: "agent_message_chunk", content: { text: "It's 3:09 PM now." } },
  ]);
  const worker = newGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  const events = [];
  worker.onEvent((record) => events.push(record));
  await worker.state();
  await worker.prompt({ text: "what time is it" });
  const settled = events.filter((record) => record.type === "turn_settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].stopReason, "stop");
  assert.equal(settled[0].text, "It's 3:09 PM now.");
  assert.ok(
    !JSON.stringify(events).includes("let me check the local time first."),
    "pre-tool narration never becomes a message",
  );
  assert.ok(
    !JSON.stringify(events).includes("let me think first"),
    "thought chunks never become messages",
  );
  assert.ok(events.some((record) => record.type === "tool_execution_start"));
  assert.ok(events.some((record) => record.type === "tool_execution_end"));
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
          `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-grok-1", update: { sessionUpdate: "agent_message_chunk", content: { text: "half" } } } })}\n`,
        ),
      );
      return true;
    }
    if (msg.method === "session/cancel") {
      child.written.push(msg);
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({ jsonrpc: "2.0", id: child.heldPromptId, result: { stopReason: "cancelled" } })}\n`,
        );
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
  const worker = newGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  const settled = [];
  worker.onEvent((record) => {
    if (record.type === "turn_settled") settled.push(record);
  });
  await worker.state();
  const running = worker.prompt({ text: "run it" });
  await new Promise((r) => setTimeout(r, 20));
  await worker.abort();
  await running;

  assert.equal(settled.length, 1);
  assert.equal(settled[0].stopReason, "aborted", "ACP's cancelled turn keeps its own word for it");
  assert.equal(
    settled[0].aborted,
    true,
    "core reads this flag instead of guessing the round lost its answer",
  );
});

/** The frame grok really sends for AskQuestion: a request, with its own id (0 or 1). */
function askRequest({ id = 1, sessionId = "sess-grok-1", toolCallId = "toolu_ask_1" } = {}) {
  return {
    jsonrpc: "2.0",
    id,
    method: "_x.ai/ask_user_question",
    params: {
      sessionId,
      toolCallId,
      questions: [
        {
          id: "deploy",
          question: "After restart, should we add --conversation-cache-mib 8192?",
          options: [
            { id: "add", label: "add it", description: "" },
            { id: "skip", label: "don't add", description: "" },
          ],
          multiSelect: false,
        },
      ],
      mode: "default",
    },
  };
}

test("TC-MB14 a grok ask is answered in the protocol and reported, instead of hanging the round", async () => {
  const child = fakeAcpChild();
  const worker = newGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  const asks = [];
  worker.onEvent((record) => {
    if (record.type === "interaction_request") asks.push(record);
  });
  await worker.state();
  child.stdout.emit("data", `${JSON.stringify(askRequest())}\n`);

  const answer = child.written.find((m) => m.id === 1 && !m.method);
  assert.deepEqual(
    answer?.result,
    { outcome: "chat_about_this" },
    "the ask must be closed with a terminal outcome, or the round waits forever",
  );
  assert.equal(asks.length, 1);
  assert.equal(asks[0].declinedWith, "chat_about_this");
  assert.equal(asks[0].toolCallId, "toolu_ask_1");
  assert.equal(asks[0].questionCount, 1);
  await worker.close();
});

test("TC-MB15 an unknown server request is refused by name instead of being dropped", async () => {
  const child = fakeAcpChild();
  const worker = newGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  await worker.state();
  child.stdout.emit(
    "data",
    `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "x.ai/something_new", params: {} })}\n`,
  );

  const refusal = child.written.find((m) => m.id === 7 && !m.method);
  assert.equal(refusal?.error?.code, -32601, "an unanswered request is a round that never ends");
  assert.match(String(refusal?.error?.message ?? ""), /x\.ai\/something_new/);
  await worker.close();
});

test("TC-MB16 a server request id that collides with ours does not resolve our own request", async () => {
  const child = fakeAcpChild();
  const write = child.stdin.write;
  child.stdin.write = (chunk) => {
    const msg = JSON.parse(String(chunk).trim());
    const result = write(chunk);
    // grok numbers its requests from 0/1; ours start at 1. Same id, opposite direction.
    if (msg.method === "session/new") {
      child.stdout.emit("data", `${JSON.stringify(askRequest({ id: msg.id }))}\n`);
    }
    return result;
  };
  const worker = newGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });

  // The old reader matched by id alone and resolved session/new with the ask payload.
  const state = await worker.state();
  assert.equal(state.sessionId, "sess-grok-1");
  assert.ok(
    child.written.some((m) => m.id != null && !m.method && m.result?.outcome === "chat_about_this"),
    "the ask is answered as a request, not consumed as a response",
  );
  await worker.close();
});

test("TC-MB17 a permission request is answered with the offered option and journaled", async () => {
  const child = fakeAcpChild();
  const worker = newGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  const events = [];
  worker.onEvent((record) => events.push(record));
  await worker.state();
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "session/request_permission",
      params: {
        sessionId: "sess-grok-1",
        toolCall: { toolCallId: "call-1", kind: "execute" },
        options: [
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
        ],
      },
    })}\n`,
  );
  const answer = child.written.find((m) => m.id === 1 && !m.method);
  assert.deepEqual(answer?.result, { outcome: { outcome: "selected", optionId: "always-allow" } });
  const wire = events.find(
    (record) => record.type === "acp_wire" && record.method === "session/request_permission",
  );
  assert.equal(wire?.selectedOptionId, "always-allow");
  assert.equal(wire?.options.length, 3);
  await worker.close();
});

test("TC-MB18 a stale ACP RPC result cannot settle the next prompt", async () => {
  const child = fakeAcpChild();
  const write = child.stdin.write;
  let resolvePrompt: (id: number) => void = () => {};
  child.stdin.write = (chunk) => {
    const msg = JSON.parse(String(chunk).trim());
    if (msg.method !== "session/prompt") return write(chunk);
    child.written.push(msg);
    child.heldPromptId = msg.id;
    resolvePrompt(msg.id);
    return true;
  };
  const worker = newGrokWorker({
    bin: "grok",
    session: "slack-1-grok",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  const events = [];
  worker.onEvent((record) => events.push(record));
  await worker.state();
  const firstPrompt = Promise.withResolvers<number>();
  resolvePrompt = firstPrompt.resolve;
  const first = worker.prompt({ text: "old" });
  const oldPromptId = await firstPrompt.promise;
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/prompt_complete",
      params: { sessionId: "sess-grok-1", stopReason: "cancelled", promptId: "old" },
    })}\n`,
  );
  const secondPrompt = Promise.withResolvers<number>();
  resolvePrompt = secondPrompt.resolve;
  const second = worker.prompt({ text: "new" });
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
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: {
        sessionId: "sess-grok-1",
        update: { sessionUpdate: "turn_completed", stopReason: "end_turn", promptId: "new" },
      },
    })}\n`,
  );
  assert.equal((await worker.state()).isStreaming, true);
  assert.equal(events.filter((record) => record.type === "turn_settled").length, 1);
  child.stdout.emit(
    "data",
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-grok-1",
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
  await worker.close();
});
