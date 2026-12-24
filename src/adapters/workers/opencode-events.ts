import type { SessionState, TurnState } from "./opencode-protocol.ts";
import { ACTIVITY_THROTTLE_MS, ACTIVITY_TYPES, SEEN_CAP, stepStopReason } from "./opencode-protocol.ts";

export function createOpencodeEvents(ctx: any) {
  const { ownedSessions, sessions, seenMessages, now, armIdle, log } = ctx;

function touch(sessionState: SessionState, { activity = false }: { activity?: boolean } = {}): void {
  armIdle();
  // Text deltas arrive in bursts; one progress frame per couple of seconds is enough.
  if (!activity) return;
  const at = now();
  if (at - sessionState.lastActivityEmittedAt < ACTIVITY_THROTTLE_MS) return;
  sessionState.lastActivityEmittedAt = at;
  emitFor(sessionState, { type: "session_activity" });
}

function emitFor(sessionState: SessionState, record: any): void {
  for (const listener of [...sessionState.listeners]) {
    try {
      listener(record);
    } catch (error) {
      log("warn", "opencode-server-listener", String(error instanceof Error ? error.message : error));
    }
  }
}

function remember(sessionState: SessionState, messageId: any): boolean {
  if (!messageId) return true;
  const key = `${sessionState.sessionId}\u0000${messageId}`;
  if (seenMessages.has(key)) return false;
  seenMessages.add(key);
  if (seenMessages.size > SEEN_CAP) seenMessages.delete(seenMessages.values().next().value as string);
  return true;
}

function settleWaiters(sessionState: SessionState): void {
  for (const done of [...sessionState.waiters]) done();
  sessionState.waiters.clear();
}

function beginTurn(sessionState: SessionState, emitStart: boolean): void {
  if (sessionState.turn?.settled) sessionState.turn = null;
  if (!sessionState.turn) sessionState.turn = { started: false, settled: false, replayed: false, texts: new Map<string, string>(), messageId: null, seq: 0 };
  sessionState.executing = true;
  touch(sessionState);
  if (!sessionState.turn.started) {
    sessionState.turn.started = true;
    if (emitStart) emitFor(sessionState, { type: "turn_start" });
  }
}

/**
 * One message_end per assistant message: the step's non-empty `session.text.ended`
 * blocks joined in arrival order, emitted when `session.step.ended` closes the step, or
 * at execution end for whatever is still held. Blocks accumulate under their own identity
 * (assistantMessageID + ordinal — the block key in OpenCode's event schema), so a
 * replayed block updates in place instead of joining a second copy. The last block's
 * assistantMessageID remains the delivery dedupe key: a replay never emits a second frame.
 */
function flushMessages(sessionState: SessionState, turn: TurnState, reason: string): boolean {
  const text = [...turn.texts.values()].join("\n\n");
  turn.texts.clear();
  if (!text) return true;
  if (!remember(sessionState, turn.messageId)) return false;
  emitFor(sessionState, {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }], stopReason: reason },
  });
  return true;
}

function finishTurn(sessionState: SessionState, reason: string): void {
  const turn = sessionState.turn;
  sessionState.turn = null;
  sessionState.executing = false;
  sessionState.promptBusy = false;
  sessionState.aborting = false;
  if (!turn || turn.settled) {
    settleWaiters(sessionState);
    armIdle();
    return;
  }
  turn.settled = true;
  if (turn.replayed || !flushMessages(sessionState, turn, reason)) {
    // A replay of an already-emitted message must not settle a newer turn either.
    settleWaiters(sessionState);
    armIdle();
    return;
  }
  emitFor(sessionState, { type: "agent_settled", stopReason: reason, ...(reason === "aborted" ? { aborted: true } : {}) });
  settleWaiters(sessionState);
  armIdle();
}

function handleEvent(event: any): void {
  const type = String(event?.type ?? "");
  const data = event?.data;
  if (!data || typeof data !== "object") return;
  const sessionId = data.sessionID ?? data.session?.id ?? null;
  if (!sessionId || !ownedSessions.has(sessionId)) return;
  const sessionState = sessions.get(sessionId);
  if (!sessionState) return;

  if (type === "session.execution.started") {
    sessionState.turn = null;
    sessionState.toolNames.clear();
    beginTurn(sessionState, true);
    return;
  }
  if (type === "session.text.ended") {
    beginTurn(sessionState, false);
    const text = typeof data.text === "string" ? data.text : "";
    if (text.trim()) {
      const messageId = data.assistantMessageID ? String(data.assistantMessageID) : null;
      const key = messageId ? `${messageId}\u0000${data.ordinal ?? ""}` : `anon\u0000${(sessionState.turn!.seq += 1)}`;
      sessionState.turn!.texts.set(key, text);
      if (messageId) sessionState.turn!.messageId = messageId;
    }
    touch(sessionState, { activity: true });
    return;
  }
  if (type === "session.step.ended") {
    const turn = sessionState.turn;
    if (turn && !turn.settled && !flushMessages(sessionState, turn, stepStopReason(data.finish))) turn.replayed = true;
    touch(sessionState, { activity: true });
    return;
  }
  if (type === "session.execution.succeeded") {
    finishTurn(sessionState, "stop");
    return;
  }
  if (type === "session.execution.failed") {
    finishTurn(sessionState, "error");
    return;
  }
  if (type === "session.execution.interrupted") {
    finishTurn(sessionState, "aborted");
    return;
  }
  if (type === "session.idle") {
    // An interrupt without an explicit interrupted frame must not deliver half a turn.
    finishTurn(sessionState, sessionState.aborting ? "aborted" : "stop");
    return;
  }
  if (type === "session.tool.input.started") {
    // The call's name lives here; `session.tool.called` carries the input but not the name.
    if (data.id) sessionState.toolNames.set(String(data.id), data.name ?? null);
    touch(sessionState, { activity: true });
    return;
  }
  if (type === "session.tool.called") {
    touch(sessionState, { activity: true });
    const toolCallId = data.id ?? null;
    emitFor(sessionState, {
      type: "tool_execution_start",
      toolName: data.name ?? (toolCallId ? sessionState.toolNames.get(String(toolCallId)) : null) ?? null,
      toolCallId,
      args: data.input,
    });
    return;
  }
  if (type === "session.tool.success" || type === "session.tool.failed") {
    touch(sessionState, { activity: true });
    const toolCallId = data.id ?? null;
    emitFor(sessionState, {
      type: "tool_execution_end",
      toolName: data.name ?? (toolCallId ? sessionState.toolNames.get(String(toolCallId)) : null) ?? null,
      toolCallId,
      isError: type === "session.tool.failed",
    });
    if (toolCallId) sessionState.toolNames.delete(String(toolCallId));
    return;
  }
  if (ACTIVITY_TYPES.has(type)) touch(sessionState, { activity: true });
}

function handleSseBlock(block: string): void {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (!data) return; // comment, id or event-only frame
  let event;
  try {
    event = JSON.parse(data);
  } catch (error) {
    log("warn", "opencode-server-frame", String(error instanceof Error ? error.message : error));
    return;
  }
  handleEvent(event);
}

  return { touch, emitFor, settleWaiters, finishTurn, handleEvent, handleSseBlock };
}
