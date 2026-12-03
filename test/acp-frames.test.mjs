import test from "node:test";
import assert from "node:assert/strict";
import {
  CONTENT_UPDATES,
  TEXT_OPEN_UPDATES,
  isContentUpdate,
  isTextOpenUpdate,
  sessionUpdateKind,
  isControlMethod,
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
