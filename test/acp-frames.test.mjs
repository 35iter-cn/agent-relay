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
});
