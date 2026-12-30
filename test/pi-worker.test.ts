import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PiWorker } from "../src/adapters/workers/pi.ts";

function fakePiChild() {
  const child = new EventEmitter();
  child.pid = 3131;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { writable: true, write: () => true, on: () => {} };
  child.kill = () => {};
  child.emitRecord = (record) => child.stdout.emit("data", `${JSON.stringify(record)}\n`);
  return child;
}

function makeWorker() {
  const child = fakePiChild();
  const worker = new PiWorker({
    bin: "pi",
    args: ["--mode", "rpc"],
    session: "k",
    cwd: "/tmp",
    env: {},
    deps: { spawn: () => child },
  });
  const events = [];
  worker.onEvent((record) => events.push(record));
  return { child, events };
}

test("TC-PW1 pi RPC stream frames become activity only and only agent_settled settles", () => {
  const { child, events } = makeWorker();
  child.emitRecord({ type: "message_start", message: { role: "assistant", content: [] } });
  child.emitRecord({ type: "message_update", message: { role: "assistant", content: [] } });
  child.emitRecord({ type: "turn_end" });
  assert.deepEqual(
    events.map((event) => event.type),
    ["session_activity", "session_activity", "session_activity"],
  );
  child.emitRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "working on it" }],
      stopReason: "toolUse",
    },
  });
  assert.deepEqual(events.at(-1), { type: "session_activity" });
  assert.equal(
    events.some((event) => event.type === "message_end" || event.type === "turn_settled"),
    false,
  );
  child.emitRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "final answer" }],
      stopReason: "stop",
    },
  });
  assert.equal(events.filter((event) => event.type === "turn_settled").length, 0);
  child.emitRecord({ type: "agent_settled", aborted: false, via: "rpc", promptId: "p1" });
  assert.deepEqual(events.at(-1), {
    type: "turn_settled",
    text: "final answer",
    stopReason: "stop",
    aborted: false,
    via: "rpc",
    promptId: "p1",
  });
});

test("TC-PW2 a toolUse boundary clears the accumulated text and settled stopReason overrides", () => {
  const { child, events } = makeWorker();
  const end = (text, stopReason) =>
    child.emitRecord({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text }], stopReason },
    });
  end("narration before tool", "toolUse");
  end("closing text", "length");
  end("late narration", "toolUse");
  child.emitRecord({ type: "agent_settled", aborted: false, stopReason: "error" });
  assert.deepEqual(events.at(-1), {
    type: "turn_settled",
    text: "",
    stopReason: "error",
    aborted: false,
    via: null,
    promptId: null,
  });
});

test("TC-PW3 non-assistant message_end is ignored and common control events pass through", () => {
  const { child, events } = makeWorker();
  child.emitRecord({
    type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "hi" }] },
  });
  assert.deepEqual(events, []);
  for (const record of [
    { type: "turn_start" },
    { type: "turn_waiting" },
    { type: "session_activity" },
    { type: "tool_execution_start", toolName: "bash", toolCallId: "t1" },
    { type: "tool_execution_end", toolName: "bash", toolCallId: "t1" },
    { type: "interaction_request", kind: "confirm", requestId: "r1" },
  ]) {
    child.emitRecord(record);
    assert.deepEqual(events.at(-1), record);
  }
});
