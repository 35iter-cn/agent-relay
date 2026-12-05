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

/**
 * Compact journal summary of one inbound ACP JSON-RPC line.
 * Keeps kinds / stopReason / sizes — never the full assistant text.
 *
 * @param {object} msg
 * @param {{ completeMethods?: Set<string> }} [opts]
 */
export function summarizeAcpWire(msg, { completeMethods = CONTROL_METHODS } = {}) {
  if (!msg || typeof msg !== "object") return { method: null };
  const summary = {
    method: msg.method ?? null,
    id: msg.id ?? null,
    hasError: Boolean(msg.error),
  };
  if (msg.method === "session/update") {
    const update = msg.params?.update ?? msg.params;
    const kind = sessionUpdateKind(update);
    summary.updateKind = kind;
    summary.sessionId = msg.params?.sessionId ?? update?.sessionId ?? null;
    const chunk = update?.content?.text ?? update?.text ?? update?.content?.[0]?.text ?? "";
    if (chunk) summary.chunkChars = String(chunk).length;
    const toolId = update?.toolCallId ?? update?.toolCall?.toolCallId ?? update?.id ?? null;
    if (toolId) summary.toolCallId = String(toolId);
    const status = update?.status ?? update?.toolCall?.status ?? null;
    if (status) summary.toolStatus = String(status);
  } else if (msg.method && completeMethods.has(msg.method)) {
    summary.sessionId = msg.params?.sessionId ?? null;
    summary.stopReason = msg.params?.stopReason ?? msg.params?.stop_reason ?? null;
    summary.promptId = msg.params?.promptId ?? msg.params?._meta?.promptId ?? null;
  } else if (msg.id != null && !msg.method) {
    summary.resultStopReason = msg.result?.stopReason ?? msg.result?.stop_reason ?? null;
    summary.resultPromptId = msg.result?._meta?.promptId ?? null;
  }
  return summary;
}
