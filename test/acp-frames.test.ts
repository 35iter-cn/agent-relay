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
  turnResultFromWire,
  shouldJournalAcpWire,
  choosePermissionOption,
  summarizePermissionOptions,
} from "../src/adapters/workers/acp-frames.ts";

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
    {
      method: "_x.ai/session/prompt_complete",
      params: { sessionId: "ses-1", stopReason: "end_turn" },
    },
    { completeMethods: new Set(["session/prompt_complete", "_x.ai/session/prompt_complete"]) },
  );
  assert.equal(complete.stopReason, "end_turn");
  assert.equal(complete.sessionId, "ses-1");

  const task = summarizeAcpWire({
    method: "_x.ai/task_completed",
    params: {
      will_wake: true,
      task_snapshot: { task_id: "t1", exit_code: 0, output: "secret-log" },
    },
  });
  assert.equal(task.willWake, true);
  assert.equal(task["task.taskId"], "t1");
  assert.equal(task["task.exitCode"], 0);
  assert.ok(Array.isArray(task.paramKeys));
  assert.equal(Object.values(task).includes("secret-log"), false);

  const turn = summarizeAcpWire({
    method: "session/update",
    params: {
      update: { sessionUpdate: "turn_completed", prompt_id: "p1", stop_reason: "end_turn" },
    },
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
  assert.equal(
    turnCompletedFromWire({ method: "_x.ai/task_completed", params: { will_wake: true } }),
    null,
  );
  assert.equal(
    turnCompletedFromWire({
      method: "_x.ai/session_notification",
      params: { sessionUpdate: "last_turn_summary", prompt_id: "x" },
    }),
    null,
  );
  const viaUpdate = turnCompletedFromWire({
    method: "session/update",
    params: {
      sessionId: "ses-2",
      update: { sessionUpdate: "turn_completed", stop_reason: "stop" },
    },
  });
  assert.equal(viaUpdate?.sessionId, "ses-2");
  assert.equal(viaUpdate?.stopReason, "stop");

  assert.equal(
    shouldJournalAcpWire({
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk" } },
    }),
    false,
  );
  assert.equal(
    shouldJournalAcpWire({ method: "_x.ai/task_completed", params: { will_wake: true } }),
    true,
  );
  assert.equal(
    shouldJournalAcpWire({
      method: "_x.ai/session_notification",
      params: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
    }),
    true,
  );
});

const GROK_PERMISSION_OPTIONS = [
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
  {
    optionId: "reject-always",
    name: "No, and don't ask again for this command",
    kind: "reject_always",
  },
];

test("TC-AP3g choosePermissionOption picks an offered allow option by kind, never an invented id", () => {
  assert.equal(choosePermissionOption(GROK_PERMISSION_OPTIONS)?.optionId, "always-allow");
  assert.equal(
    choosePermissionOption([
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "reject-once", kind: "reject_once" },
    ])?.optionId,
    "allow-once",
  );
  assert.equal(choosePermissionOption([{ optionId: "reject-once", kind: "reject_once" }]), null);
  assert.equal(choosePermissionOption([]), null);
  assert.equal(choosePermissionOption(null), null);
  assert.deepEqual(summarizePermissionOptions(GROK_PERMISSION_OPTIONS), [
    { optionId: "always-allow", kind: "allow_always" },
    { optionId: "allow-once", kind: "allow_once" },
    { optionId: "reject-once", kind: "reject_once" },
    { optionId: "reject-always", kind: "reject_always" },
  ]);
});

test("TC-AP3h permission requests are journaled with offered options and the selected option", () => {
  const msg = {
    jsonrpc: "2.0",
    id: 7,
    method: "session/request_permission",
    params: {
      sessionId: "ses-1",
      toolCall: {
        toolCallId: "call-1",
        kind: "execute",
        title: "Execute a command",
        _meta: { "x.ai/tool": { name: "run_terminal_command" } },
      },
      options: GROK_PERMISSION_OPTIONS,
    },
  };
  assert.equal(shouldJournalAcpWire(msg), true);
  const summary = summarizeAcpWire(msg, {
    selectedOptionId: "always-allow",
    selectedOptionKind: "allow_always",
  });
  assert.equal(summary.method, "session/request_permission");
  assert.equal(summary.sessionId, "ses-1");
  assert.equal(summary.toolCallId, "call-1");
  assert.equal(summary.toolKind, "execute");
  assert.equal(summary.toolName, "run_terminal_command");
  assert.deepEqual(summary.options, [
    { optionId: "always-allow", kind: "allow_always" },
    { optionId: "allow-once", kind: "allow_once" },
    { optionId: "reject-once", kind: "reject_once" },
    { optionId: "reject-always", kind: "reject_always" },
  ]);
  assert.equal(summary.selectedOptionId, "always-allow");
  assert.equal(summary.selectedOptionKind, "allow_always");
  assert.equal(summary.outcome, "selected");
  assert.equal(
    Object.values(summary).includes("Yes, proceed"),
    false,
    "option labels are not copied into the journal",
  );

  const cancelled = summarizeAcpWire(msg);
  assert.equal(cancelled.selectedOptionId, null);
  assert.equal(cancelled.outcome, "cancelled");
});

test("TC-AP3i turnResultFromWire matches a cost-bearing usage_update and journals it", () => {
  const hit = turnResultFromWire({
    method: "session/update",
    params: {
      sessionId: "ses-1",
      update: {
        sessionUpdate: "usage_update",
        used: 12677,
        size: 262144,
        cost: { amount: 0.076556, currency: "USD" },
        _meta: { "_claude/origin": { kind: "task-notification" } },
      },
    },
  });
  assert.deepEqual(hit, { sessionId: "ses-1" });
  assert.equal(
    turnResultFromWire({
      method: "session/update",
      params: { update: { sessionUpdate: "usage_update", used: 100 } },
    }),
    null,
  );
  assert.equal(
    turnResultFromWire({
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk" } },
    }),
    null,
  );
  assert.equal(
    turnResultFromWire({
      method: "_x.ai/session_notification",
      params: { sessionUpdate: "turn_completed" },
    }),
    null,
  );
  assert.equal(
    shouldJournalAcpWire({
      method: "session/update",
      params: { update: { sessionUpdate: "usage_update", cost: { amount: 1, currency: "USD" } } },
    }),
    true,
  );
  assert.equal(
    shouldJournalAcpWire({
      method: "session/update",
      params: { update: { sessionUpdate: "usage_update" } },
    }),
    false,
  );
  const summary = summarizeAcpWire({
    method: "session/update",
    params: {
      sessionId: "ses-1",
      update: {
        sessionUpdate: "usage_update",
        cost: { amount: 1, currency: "USD" },
        _meta: { "_claude/origin": { kind: "task-notification" } },
      },
    },
  });
  assert.equal(summary.updateKind, "usage_update");
  assert.equal(summary.originKind, "task-notification");
  assert.equal(summary.sessionId, "ses-1");
});
