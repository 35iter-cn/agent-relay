type Frame = Record<string, unknown>;

const rec = (value: unknown): Frame => (value && typeof value === "object" ? (value as Frame) : {});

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

export function sessionUpdateKind(update: unknown): string | null {
  if (!update || typeof update !== "object") return null;
  const source = update as Frame;
  const kind = source.sessionUpdate ?? source.kind ?? source.type ?? null;
  return kind == null ? null : String(kind);
}

export function isContentUpdate(kind: unknown): boolean {
  return typeof kind === "string" && CONTENT_UPDATES.has(kind);
}

export function isTextOpenUpdate(kind: unknown): boolean {
  return typeof kind === "string" && TEXT_OPEN_UPDATES.has(kind);
}

export const CONTROL_METHODS = new Set(["session/prompt_complete", "session/request_permission"]);

export function isControlMethod(method: unknown): boolean {
  return (
    (typeof method === "string" && CONTROL_METHODS.has(method)) ||
    method === "session/prompt_complete"
  );
}

export interface TurnCompletedWire {
  sessionId: string | null;
  stopReason: string;
  promptId: string | null;
}

export function turnCompletedFromWire(msg: unknown): TurnCompletedWire | null {
  if (!msg || typeof msg !== "object") return null;
  const message = msg as Frame;
  if (!message.method) return null;
  const method = String(message.method);
  const asUpdate = (rawUpdate: unknown, rawSessionId: unknown): TurnCompletedWire | null => {
    if (!rawUpdate || typeof rawUpdate !== "object") return null;
    const update = rawUpdate as Frame;
    const kind = sessionUpdateKind(update) ?? update.sessionUpdate ?? null;
    if (kind !== "turn_completed") return null;
    const sessionId = rawSessionId ?? update.sessionId ?? null;
    const stopReason = update.stop_reason ?? update.stopReason ?? "end_turn";
    const promptId = update.prompt_id ?? update.promptId ?? null;
    return {
      sessionId: sessionId == null ? null : String(sessionId),
      stopReason: stopReason == null ? "end_turn" : String(stopReason),
      promptId: promptId == null ? null : String(promptId),
    };
  };
  if (method === "_x.ai/session_notification" || method === "x.ai/session_notification") {
    const params = rec(message.params);
    return asUpdate(
      params.update && typeof params.update === "object" ? params.update : params,
      params.sessionId ?? null,
    );
  }
  if (
    method === "session/update" ||
    method === "_x.ai/session/update" ||
    method === "x.ai/session/update"
  ) {
    const params = rec(message.params);
    return asUpdate(params.update ?? params, params.sessionId ?? null);
  }
  return null;
}

export interface TurnResultWire {
  sessionId: string | null;
}

export function turnResultFromWire(msg: unknown): TurnResultWire | null {
  if (!msg || typeof msg !== "object") return null;
  const message = msg as Frame;
  if (message.method !== "session/update") return null;
  const params = rec(message.params);
  const update = params.update ?? params;
  if (!update || typeof update !== "object") return null;
  if (sessionUpdateKind(update) !== "usage_update") return null;
  const updateRecord = update as Frame;
  const cost = updateRecord.cost;
  if (!cost || typeof cost !== "object") return null;
  const rawId = params.sessionId ?? updateRecord.sessionId ?? null;
  return { sessionId: rawId == null ? null : String(rawId) };
}

export function shouldJournalAcpWire(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const message = msg as Frame;
  if (!message.method) return false;
  if (turnCompletedFromWire(msg)) return true;
  if (turnResultFromWire(msg)) return true;
  const method = String(message.method);
  if (method === "session/request_permission") return true;
  if (method.startsWith("_x.ai/") || method.startsWith("x.ai/")) return true;
  if (method.includes("prompt_complete")) return true;
  return false;
}

export interface PermissionOption {
  optionId?: string;
  kind?: string;
}

export function summarizePermissionOptions(options: unknown): PermissionOption[] {
  if (!Array.isArray(options)) return [];
  return options
    .filter((option) => option && typeof option === "object")
    .map((option) => {
      const source = option as Frame;
      const item: PermissionOption = {};
      if (typeof source.optionId === "string") item.optionId = source.optionId;
      if (typeof source.kind === "string") item.kind = source.kind;
      return item;
    })
    .filter((item) => Object.keys(item).length > 0);
}

export function choosePermissionOption(options: unknown): PermissionOption | null {
  if (!Array.isArray(options)) return null;
  const usable = options
    .filter((option): option is PermissionOption =>
      Boolean(
        option &&
        typeof option === "object" &&
        typeof (option as Frame).optionId === "string" &&
        String((option as Frame).optionId).length > 0,
      ),
    )
    .map((option) => option as PermissionOption);
  const byKind = (kind: string) =>
    usable.find((option) => String(option.kind ?? "").toLowerCase() === kind);
  const always = byKind("allow_always");
  if (always) return always;
  const once = byKind("allow_once");
  if (once) return once;
  return (
    usable.find((option) =>
      String(option.kind ?? "")
        .toLowerCase()
        .startsWith("allow"),
    ) ?? null
  );
}

export function pickAcpWireFields(obj: unknown): Record<string, unknown> {
  if (!obj || typeof obj !== "object") return {};
  const source = obj as Frame;
  const out: Record<string, unknown> = {};
  const copy = (key: string, ...aliases: string[]) => {
    for (const name of [key, ...aliases]) {
      if (source[name] == null) continue;
      const value = source[name];
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        out[key] = value;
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
  if (
    Array.isArray(obj) === false &&
    source.task_snapshot &&
    typeof source.task_snapshot === "object"
  ) {
    const snap = pickAcpWireFields(source.task_snapshot);
    for (const [k, v] of Object.entries(snap)) out[`task.${k}`] = v;
  }
  const keys = Object.keys(source);
  if (keys.length) out.paramKeys = keys.slice(0, 24);
  return out;
}

export function summarizeAcpWire(
  msg: unknown,
  {
    completeMethods = CONTROL_METHODS,
    selectedOptionId = null,
    selectedOptionKind = null,
  }: {
    completeMethods?: Set<string>;
    selectedOptionId?: unknown;
    selectedOptionKind?: unknown;
  } = {},
): Record<string, unknown> {
  if (!msg || typeof msg !== "object") return { method: null };
  const message = msg as Frame;
  const summary: Record<string, unknown> = {
    method: message.method ?? null,
    id: message.id ?? null,
    hasError: Boolean(message.error),
  };
  if (message.method === "session/request_permission") {
    const params = rec(message.params);
    const meta = rec(params._meta);
    summary.sessionId = params.sessionId ?? meta.requestingSessionId ?? null;
    const toolCall = rec(params.toolCall);
    const toolId = toolCall.toolCallId ?? params.toolCallId ?? null;
    if (toolId != null) summary.toolCallId = String(toolId);
    const toolKind = toolCall.kind ?? null;
    if (toolKind != null) summary.toolKind = String(toolKind);
    const toolMeta = rec(toolCall._meta);
    const toolDef = rec(toolMeta["x.ai/tool"]);
    const toolName = toolDef.name ?? null;
    if (toolName != null) summary.toolName = String(toolName);
    summary.options = summarizePermissionOptions(params.options);
    summary.selectedOptionId = selectedOptionId ?? null;
    summary.selectedOptionKind = selectedOptionKind ?? null;
    summary.outcome = selectedOptionId ? "selected" : "cancelled";
    summary.paramKeys = Object.keys(params).slice(0, 24);
  } else if (message.method === "session/update") {
    const params = rec(message.params);
    const update = rec(params.update ?? params);
    const kind = sessionUpdateKind(update);
    summary.updateKind = kind;
    summary.sessionId = params.sessionId ?? update.sessionId ?? null;
    const content = rec(update.content);
    const contentList = Array.isArray(update.content) ? update.content : [];
    const firstContent = rec(contentList[0]);
    const chunk = content.text ?? update.text ?? firstContent.text ?? "";
    if (chunk) summary.chunkChars = String(chunk).length;
    const toolCall = rec(update.toolCall);
    const toolId = update.toolCallId ?? toolCall.toolCallId ?? update.id ?? null;
    if (toolId) summary.toolCallId = String(toolId);
    const status = update.status ?? toolCall.status ?? null;
    if (status) summary.toolStatus = String(status);
    Object.assign(summary, pickAcpWireFields(update));
    const meta = rec(update._meta);
    const origin = rec(meta["_claude/origin"]);
    if (origin && typeof origin === "object" && typeof origin.kind === "string")
      summary.originKind = origin.kind;
  } else if (typeof message.method === "string" && completeMethods.has(message.method)) {
    const params = rec(message.params);
    summary.sessionId = params.sessionId ?? null;
    Object.assign(summary, pickAcpWireFields(params));
    const meta = rec(params._meta);
    summary.stopReason = summary.stopReason ?? params.stopReason ?? params.stop_reason ?? null;
    summary.promptId = summary.promptId ?? params.promptId ?? meta.promptId ?? null;
  } else if (
    typeof message.method === "string" &&
    (message.method.startsWith("_x.ai/") || message.method.startsWith("x.ai/"))
  ) {
    const params = rec(message.params);
    summary.sessionId = params.sessionId ?? null;
    Object.assign(summary, pickAcpWireFields(params));
    if (params.update && typeof params.update === "object") {
      summary.updateKind = sessionUpdateKind(params.update) ?? summary.updateKind;
      Object.assign(summary, pickAcpWireFields(params.update));
    }
  } else if (message.id != null && !message.method) {
    const result = rec(message.result);
    const meta = rec(result._meta);
    summary.resultStopReason = result.stopReason ?? result.stop_reason ?? null;
    summary.resultPromptId = meta.promptId ?? null;
    Object.assign(summary, pickAcpWireFields(result));
  }
  return summary;
}
