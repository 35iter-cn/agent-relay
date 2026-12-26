import type { Log } from "../../application/contracts/config.ts";
import type { SessionState, TurnState } from "./opencode-protocol.ts";
import {
  ACTIVITY_THROTTLE_MS,
  ACTIVITY_TYPES,
  SEEN_CAP,
  stepStopReason,
} from "./opencode-protocol.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { WorkerRecord } from "./types.ts";

type Frame = Record<string, unknown>;
const rec = (value: unknown): Frame => (value && typeof value === "object" ? (value as Frame) : {});

export interface OpencodeEventsContext {
  ownedSessions: Set<string>;
  sessions: Map<string, SessionState>;
  seenMessages: Set<string>;
  now: () => number;
  armIdle: () => void;
  log: Log;
}

export function createOpencodeEvents(ctx: OpencodeEventsContext) {
  const { ownedSessions, sessions, seenMessages, now, armIdle, log } = ctx;

  function touch(
    sessionState: SessionState,
    { activity = false }: { activity?: boolean } = {},
  ): void {
    armIdle();
    // Text deltas arrive in bursts; one progress frame per couple of seconds is enough.
    if (!activity) return;
    const at = now();
    if (at - sessionState.lastActivityEmittedAt < ACTIVITY_THROTTLE_MS) return;
    sessionState.lastActivityEmittedAt = at;
    emitFor(sessionState, { type: "session_activity" });
  }

  function emitFor(sessionState: SessionState, record: WorkerRecord): void {
    for (const listener of [...sessionState.listeners]) {
      try {
        listener(record);
      } catch (error) {
        log("warn", "opencode-server-listener", errorMessage(error));
      }
    }
  }

  function remember(sessionState: SessionState, messageId: unknown): boolean {
    if (!messageId) return true;
    const key = `${sessionState.sessionId}\u0000${String(messageId)}`;
    if (seenMessages.has(key)) return false;
    seenMessages.add(key);
    if (seenMessages.size > SEEN_CAP) {
      const first = seenMessages.values().next().value;
      if (typeof first === "string") seenMessages.delete(first);
    }
    return true;
  }

  function settleWaiters(sessionState: SessionState): void {
    for (const done of [...sessionState.waiters]) done();
    sessionState.waiters.clear();
  }

  function beginTurn(sessionState: SessionState, emitStart: boolean): void {
    if (sessionState.turn?.settled) sessionState.turn = null;
    if (!sessionState.turn)
      sessionState.turn = {
        started: false,
        settled: false,
        replayed: false,
        texts: new Map<string, string>(),
        messageId: null,
        seq: 0,
      };
    sessionState.executing = true;
    touch(sessionState);
    if (!sessionState.turn.started) {
      sessionState.turn.started = true;
      if (emitStart) emitFor(sessionState, { type: "turn_start" });
    }
  }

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
      settleWaiters(sessionState);
      armIdle();
      return;
    }
    emitFor(sessionState, {
      type: "agent_settled",
      stopReason: reason,
      ...(reason === "aborted" ? { aborted: true } : {}),
    });
    settleWaiters(sessionState);
    armIdle();
  }

  function handleEvent(rawEvent: unknown): void {
    const event = rec(rawEvent);
    const type = String(event.type ?? "");
    const data = rec(event.data);
    if (!event.data || typeof event.data !== "object") return;
    const sessionIdValue = data.sessionID ?? rec(data.session).id ?? null;
    if (!sessionIdValue || !ownedSessions.has(String(sessionIdValue))) return;
    const sessionId = String(sessionIdValue);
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
        const key = messageId
          ? `${messageId}\u0000${String(data.ordinal ?? "")}`
          : `anon\u0000${(sessionState.turn!.seq += 1)}`;
        sessionState.turn!.texts.set(key, text);
        if (messageId) sessionState.turn!.messageId = messageId;
      }
      touch(sessionState, { activity: true });
      return;
    }
    if (type === "session.step.ended") {
      const turn = sessionState.turn;
      if (turn && !turn.settled && !flushMessages(sessionState, turn, stepStopReason(data.finish)))
        turn.replayed = true;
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
      finishTurn(sessionState, sessionState.aborting ? "aborted" : "stop");
      return;
    }
    if (type === "session.tool.input.started") {
      if (data.id)
        sessionState.toolNames.set(String(data.id), data.name == null ? null : String(data.name));
      touch(sessionState, { activity: true });
      return;
    }
    if (type === "session.tool.called") {
      touch(sessionState, { activity: true });
      const toolCallId = data.id ?? null;
      emitFor(sessionState, {
        type: "tool_execution_start",
        toolName:
          data.name ?? (toolCallId ? sessionState.toolNames.get(String(toolCallId)) : null) ?? null,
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
        toolName:
          data.name ?? (toolCallId ? sessionState.toolNames.get(String(toolCallId)) : null) ?? null,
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
    if (!data) return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch (error) {
      log("warn", "opencode-server-frame", errorMessage(error));
      return;
    }
    handleEvent(event);
  }

  return { touch, emitFor, settleWaiters, finishTurn, handleEvent, handleSseBlock };
}
