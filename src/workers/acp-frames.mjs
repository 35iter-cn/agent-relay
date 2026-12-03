/**
 * ACP session/update classification. Core must not import frame kind names from here
 * into its state machine — only workers/pool use this table (C-6).
 */

/** Frames that may open a turn / drive turn_start. user_message_chunk is excluded. */
export const CONTENT_UPDATES = new Set([
  "agent_message_chunk",
  "agent_message",
  "message",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** Assistant text only — opens ephemeral synthetic delivery (Spec 03 AC-14). */
export const TEXT_OPEN_UPDATES = new Set(["agent_message_chunk", "agent_message", "message"]);

export function sessionUpdateKind(update) {
  if (!update || typeof update !== "object") return null;
  return update.sessionUpdate ?? update.kind ?? update.type ?? null;
}

export function isContentUpdate(kind) {
  return CONTENT_UPDATES.has(kind);
}

export function isTextOpenUpdate(kind) {
  return TEXT_OPEN_UPDATES.has(kind);
}

/** Control-plane methods that must not be dropped by a content-only router. */
export const CONTROL_METHODS = new Set([
  "session/prompt_complete",
  "session/request_permission",
]);

export function isControlMethod(method) {
  return CONTROL_METHODS.has(method) || method === "session/prompt_complete";
}
