import test from "node:test";
import assert from "node:assert/strict";
import {
  CONTENT_UPDATES,
  TEXT_OPEN_UPDATES,
  isContentUpdate,
  isTextOpenUpdate,
  sessionUpdateKind,
  isControlMethod,
  summarizeAcpWire,
  pickAcpWireFields,
  turnCompletedFromWire,
  shouldJournalAcpWire,
} from "../src/workers/acp-frames.mjs";

test("TC-AP3a user_message_chunk is not content and does not open text", () => {
  assert.equal(isContentUpdate("user_message_chunk"), false);
  assert.equal(isTextOpenUpdate("user_message_chunk"), false);
  assert.ok(!CONTENT_UPDATES.has("user_message_chunk"));
});

test("TC-AP3b assistant text opens; tool/plan/thought are content but not text-open", () => {
  assert.equal(isTextOpenUpdate("agent_message_chunk"), true);
  assert.equal(isContentUpdate("tool_call"), true);
  assert.equal(isTextOpenUpdate("tool_call"), false);
  assert.equal(isContentUpdate("plan"), true);
  assert.equal(isTextOpenUpdate("plan"), false);
  assert.ok(TEXT_OPEN_UPDATES.has("agent_message_chunk"));
});

test("TC-AP3c sessionUpdateKind reads sessionUpdate first", () => {
  assert.equal(sessionUpdateKind({ sessionUpdate: "agent_message_chunk" }), "agent_message_chunk");
  assert.equal(sessionUpdateKind({ kind: "tool_call" }), "tool_call");
  assert.equal(sessionUpdateKind(null), null);
});

test("TC-AP3d control methods are recognized", () => {
  assert.equal(isControlMethod("session/prompt_complete"), true);
  assert.equal(isControlMethod("session/request_permission"), true);
  assert.equal(isControlMethod("session/update"), false);
});

test("TC-AP3e summarizeAcpWire keeps kind and sizes, not body text", () => {
  const chunk = summarizeAcpWire({
    method: "session/update",
    params: {
      sessionId: "ses-1",
      update: { sessionUpdate: "agent_message_chunk", content: { text: "hello world" } },
    },
  });
  assert.equal(chunk.updateKind, "agent_message_chunk");
  assert.equal(chunk.sessionId, "ses-1");
  assert.equal(chunk.chunkChars, 11);
  assert.equal(chunk.method, "session/update");
  assert.equal(Object.hasOwn(chunk, "text"), false);

  const complete = summarizeAcpWire(
    { method: "_x.ai/session/prompt_complete", params: { sessionId: "ses-1", stopReason: "end_turn" } },
    { completeMethods: new Set(["session/prompt_complete", "_x.ai/session/prompt_complete"]) },
  );
  assert.equal(complete.stopReason, "end_turn");
  assert.equal(complete.sessionId, "ses-1");

  const task = summarizeAcpWire({
    method: "_x.ai/task_completed",
    params: { will_wake: true, task_snapshot: { task_id: "t1", exit_code: 0, output: "secret-log" } },
  });
  assert.equal(task.willWake, true);
  assert.equal(task["task.taskId"], "t1");
  assert.equal(task["task.exitCode"], 0);
  assert.ok(Array.isArray(task.paramKeys));
  assert.equal(Object.values(task).includes("secret-log"), false);

  const turn = summarizeAcpWire({
    method: "session/update",
    params: { update: { sessionUpdate: "turn_completed", prompt_id: "p1", stop_reason: "end_turn" } },
  });
  assert.equal(turn.updateKind, "turn_completed");
  assert.equal(turn.promptId, "p1");
  assert.equal(turn.stopReason, "end_turn");

  assert.equal(pickAcpWireFields({ will_wake: false }).willWake, false);
});

test("TC-AP3f turnCompletedFromWire matches live Grok session_notification shape", () => {
  const hit = turnCompletedFromWire({
    method: "_x.ai/session_notification",
    params: {
      sessionId: "ses-1",
      sessionUpdate: "turn_completed",
      prompt_id: "task-completed-1#abc",
      stop_reason: "end_turn",
      usage: {},
      elapsed_ms: 12,
    },
  });
  assert.deepEqual(hit, {
    sessionId: "ses-1",
    stopReason: "end_turn",
    promptId: "task-completed-1#abc",
  });
  assert.equal(turnCompletedFromWire({ method: "_x.ai/task_completed", params: { will_wake: true } }), null);
  assert.equal(
    turnCompletedFromWire({
      method: "_x.ai/session_notification",
      params: { sessionUpdate: "last_turn_summary", prompt_id: "x" },
    }),
    null,
  );
  const viaUpdate = turnCompletedFromWire({
    method: "session/update",
    params: { sessionId: "ses-2", update: { sessionUpdate: "turn_completed", stop_reason: "stop" } },
  });
  assert.equal(viaUpdate?.sessionId, "ses-2");
  assert.equal(viaUpdate?.stopReason, "stop");

  assert.equal(shouldJournalAcpWire({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk" } } }), false);
  assert.equal(shouldJournalAcpWire({ method: "_x.ai/task_completed", params: { will_wake: true } }), true);
  assert.equal(
    shouldJournalAcpWire({
      method: "_x.ai/session_notification",
      params: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
    }),
    true,
  );
});
