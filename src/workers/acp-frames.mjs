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
 * Grok host auto-wake ends a turn with a vendor notification, not session/prompt_complete:
 *   method: _x.ai/session_notification
 *   params: { sessionUpdate: "turn_completed", prompt_id, stop_reason, usage?, elapsed_ms? }
 * Some builds also put the same payload on session/update. Returns null when not that frame.
 *
 * @param {object} msg
 * @returns {{ sessionId: string|null, stopReason: string, promptId: string|null } | null}
 */
export function turnCompletedFromWire(msg) {
  if (!msg || typeof msg !== "object" || !msg.method) return null;
  const method = String(msg.method);
  const asUpdate = (update, sessionId) => {
    if (!update || typeof update !== "object") return null;
    const kind = sessionUpdateKind(update) ?? update.sessionUpdate ?? null;
    if (kind !== "turn_completed") return null;
    return {
      sessionId: sessionId ?? update.sessionId ?? null,
      stopReason: update.stop_reason ?? update.stopReason ?? "end_turn",
      promptId: update.prompt_id ?? update.promptId ?? null,
    };
  };
  if (method === "_x.ai/session_notification" || method === "x.ai/session_notification") {
    const params = msg.params ?? {};
    // Live wire nests fields on params itself (not params.update).
    return asUpdate(params.update && typeof params.update === "object" ? params.update : params, params.sessionId ?? null);
  }
  if (method === "session/update" || method === "_x.ai/session/update" || method === "x.ai/session/update") {
    const params = msg.params ?? {};
    return asUpdate(params.update ?? params, params.sessionId ?? null);
  }
  return null;
}

/** Journal only vendor / terminal frames — not every agent_message_chunk. */
export function shouldJournalAcpWire(msg) {
  if (!msg || typeof msg !== "object" || !msg.method) return false;
  if (turnCompletedFromWire(msg)) return true;
  const method = String(msg.method);
  if (method.startsWith("_x.ai/") || method.startsWith("x.ai/")) return true;
  if (method.includes("prompt_complete")) return true;
  return false;
}

/** Pick scalar/diagnostic fields from a vendor/update object; never copy free text bodies. */
export function pickAcpWireFields(obj) {
  if (!obj || typeof obj !== "object") return {};
  const out = {};
  const copy = (key, ...aliases) => {
    for (const name of [key, ...aliases]) {
      if (obj[name] == null) continue;
      const v = obj[name];
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        out[key] = v;
        return;
      }
    }
  };
  copy("promptId", "prompt_id");
  copy("stopReason", "stop_reason");
  copy("willWake", "will_wake");
  copy("authoritative");
  copy("taskId", "task_id");
  copy("outcome");
  copy("completionKind", "completion_kind");
  copy("toolCallId", "tool_call_id");
  copy("exitCode", "exit_code");
  copy("sessionUpdate");
  if (Array.isArray(obj) === false && obj.task_snapshot && typeof obj.task_snapshot === "object") {
    const snap = pickAcpWireFields(obj.task_snapshot);
    for (const [k, v] of Object.entries(snap)) out[`task.${k}`] = v;
  }
  const keys = Object.keys(obj);
  if (keys.length) out.paramKeys = keys.slice(0, 24);
  return out;
}

/**
 * Compact journal summary of one inbound ACP JSON-RPC line.
 * Keeps kinds / stopReason / sizes / vendor scalars — never the full assistant text.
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
    Object.assign(summary, pickAcpWireFields(update));
  } else if (msg.method && completeMethods.has(msg.method)) {
    summary.sessionId = msg.params?.sessionId ?? null;
    Object.assign(summary, pickAcpWireFields(msg.params ?? {}));
    summary.stopReason = summary.stopReason ?? msg.params?.stopReason ?? msg.params?.stop_reason ?? null;
    summary.promptId = summary.promptId ?? msg.params?.promptId ?? msg.params?._meta?.promptId ?? null;
  } else if (typeof msg.method === "string" && (msg.method.startsWith("_x.ai/") || msg.method.startsWith("x.ai/"))) {
    // Vendor notifications: task_completed, turn_completed rail, monitor_event, …
    summary.sessionId = msg.params?.sessionId ?? null;
    Object.assign(summary, pickAcpWireFields(msg.params ?? {}));
    if (msg.params?.update && typeof msg.params.update === "object") {
      summary.updateKind = sessionUpdateKind(msg.params.update) ?? summary.updateKind;
      Object.assign(summary, pickAcpWireFields(msg.params.update));
    }
  } else if (msg.id != null && !msg.method) {
    summary.resultStopReason = msg.result?.stopReason ?? msg.result?.stop_reason ?? null;
    summary.resultPromptId = msg.result?._meta?.promptId ?? null;
    Object.assign(summary, pickAcpWireFields(msg.result ?? {}));
  }
  return summary;
}
