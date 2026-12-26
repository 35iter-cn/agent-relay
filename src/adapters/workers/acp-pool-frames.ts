import type { PoolFramesContext, PoolSlot } from "./acp-pool-types.ts";
import { INTERACTION_REQUEST } from "../../application/contracts/workers.ts";
import {
  choosePermissionOption,
  isContentUpdate,
  isTextOpenUpdate,
  sessionUpdateKind,
  shouldJournalAcpWire,
  summarizeAcpWire,
  turnCompletedFromWire,
  turnResultFromWire,
} from "./acp-frames.ts";
import { ASK_DECLINE_OUTCOME, ASK_METHODS } from "./contract.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { WorkerRecord } from "./types.ts";

type Frame = Record<string, unknown>;
const rec = (value: unknown): Frame => (value && typeof value === "object" ? (value as Frame) : {});

export function createAcpPoolFrames(ctx: PoolFramesContext) {
  const { pool, completeMethods, pending, write, emitFor, log, droppedOnce } = ctx;

  function resolveParentSessionId(rawId: unknown): string | null {
    if (!rawId) return null;
    const id = String(rawId);
    return pool.childToParent.get(id) ?? (pool.slots.has(id) ? id : null);
  }

  function closeAssistantMessage(slot: PoolSlot, sessionId: string, reason: string): void {
    if (!slot.assistantText) return;
    emitFor(sessionId, {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: slot.assistantText }],
        stopReason: reason,
      },
    });
    slot.assistantText = "";
    emitFor(sessionId, { type: "message_start", message: { role: "assistant" } });
  }

  function touchActivity(sessionId: string): void {
    const slot = pool.slots.get(sessionId);
    if (!slot) return;
    slot.lastActivityAt = Date.now();
    emitFor(sessionId, { type: "session_activity" });
  }

  function dropFrame(sessionId: unknown, kind: unknown, reason: string): void {
    const sid = String(sessionId ?? "none");
    let seen = droppedOnce.get(sid);
    if (!seen) {
      seen = new Set();
      droppedOnce.set(sid, seen);
    }
    if (seen.has(reason)) return;
    seen.add(reason);
    log("warn", "acp-pool-frame-dropped", `${sid} ${reason} ${kind ?? "unknown"}`);
  }

  function handleUpdate(rawSessionId: unknown, rawUpdate: unknown): void {
    if (!rawUpdate || typeof rawUpdate !== "object") return;
    const update = rawUpdate as Frame;
    const sessionId = rawSessionId == null ? null : String(rawSessionId);
    const mappedParent = sessionId ? pool.childToParent.get(sessionId) : undefined;
    if (mappedParent) {
      touchActivity(mappedParent);
      return;
    }
    const slot = sessionId ? pool.slots.get(sessionId) : undefined;
    const nestedSession = update.sessionId == null ? null : String(update.sessionId);
    if (slot && nestedSession && nestedSession !== sessionId) {
      pool.childToParent.set(nestedSession, sessionId ?? "");
      touchActivity(sessionId ?? "");
      return;
    }
    if (!slot || !sessionId) {
      dropFrame(sessionId, sessionUpdateKind(update), "unknown-session");
      return;
    }
    const updateKind = sessionUpdateKind(update);
    if (!isContentUpdate(updateKind)) return;
    if (isTextOpenUpdate(updateKind)) {
      const content = rec(update.content);
      const contentList = Array.isArray(update.content) ? update.content : [];
      const first = rec(contentList[0]);
      const chunk = content.text ?? update.text ?? first.text ?? "";
      if (!slot.turnOpen) {
        slot.turnOpen = true;
        slot.firstContentAt = Date.now();
        emitFor(sessionId, { type: "turn_start" });
        emitFor(sessionId, { type: "message_start", message: { role: "assistant" } });
      }
      if (chunk) {
        slot.assistantText += String(chunk);
        slot.turnHadText = true;
        slot.lastActivityAt = Date.now();
        emitFor(sessionId, {
          type: "message_update",
          message: { role: "assistant", content: [{ type: "text", text: slot.assistantText }] },
        });
      }
      return;
    }
    if (updateKind === "tool_call" || updateKind === "tool_call_update") {
      if (updateKind === "tool_call") closeAssistantMessage(slot, sessionId, "toolUse");
      if (!slot.turnOpen) {
        slot.turnOpen = true;
        slot.firstContentAt = Date.now();
        emitFor(sessionId, { type: "turn_start" });
      }
      slot.lastActivityAt = Date.now();
      emitFor(sessionId, {
        type: "message_update",
        message: { role: "assistant", content: [] },
        tool: update,
      });
      return;
    }
    if (updateKind === "agent_thought_chunk" || updateKind === "plan") {
      if (!slot.turnOpen) {
        slot.turnOpen = true;
        slot.firstContentAt = Date.now();
        emitFor(sessionId, { type: "turn_start" });
      }
      slot.lastActivityAt = Date.now();
    }
  }

  function settleTurn(
    sessionId: string | null | undefined,
    stopReason: string = "end_turn",
    detail: { via?: unknown; promptId?: unknown } = {},
  ): void {
    const parentId =
      resolveParentSessionId(sessionId) ?? (sessionId == null ? null : String(sessionId));
    if (!parentId) return;
    const slot = pool.slots.get(parentId);
    if (!slot) return;
    const reason =
      stopReason === "cancelled" || stopReason === "cancel"
        ? "aborted"
        : stopReason === "end_turn"
          ? "stop"
          : stopReason;
    const chars = slot.assistantText.length;
    if (slot.assistantText) {
      emitFor(parentId, {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: slot.assistantText }],
          stopReason: reason,
        },
      });
    }
    if (slot.turnOpen) emitFor(parentId, { type: "turn_end" });
    slot.turnOpen = false;
    slot.promptBusy = false;
    slot.running = false;
    slot.idleSince = Date.now();
    slot.firstContentAt = null;
    slot.assistantText = "";
    slot.turnHadText = false;
    emitFor(parentId, {
      type: "agent_settled",
      stopReason: reason,
      aborted: reason === "aborted",
      chars,
      via: detail.via ?? null,
      promptId: detail.promptId ?? null,
    });
    for (const done of [...(slot.settleWaiters ?? [])]) done();
  }

  function handleMessage(rawMsg: unknown): void {
    if (!rawMsg || typeof rawMsg !== "object") return;
    const msg = rawMsg as Frame;
    const params = rec(msg.params);
    const updateParam = rec(params.update);
    const rawParamsSession = params.sessionId ?? updateParam.sessionId ?? null;
    const sidHint = rawParamsSession == null ? null : String(rawParamsSession);
    const parentHint = resolveParentSessionId(sidHint) ?? sidHint;
    const slotHint = parentHint ? pool.slots.get(parentHint) : null;
    if (
      !slotHint?.promptBusy &&
      shouldJournalAcpWire(msg) &&
      msg.method !== "session/request_permission"
    ) {
      const target =
        parentHint && pool.slots.has(parentHint) ? parentHint : ([...pool.slots.keys()][0] ?? null);
      if (target) {
        emitFor(target, {
          type: "acp_wire",
          promptBusy: false,
          ...summarizeAcpWire(msg, { completeMethods }),
        });
      } else {
        log(
          "info",
          "acp-wire-unmapped",
          JSON.stringify(summarizeAcpWire(msg, { completeMethods })),
        );
      }
    }
    const turnDone = turnCompletedFromWire(msg);
    if (turnDone) {
      const sid = resolveParentSessionId(turnDone.sessionId) ?? turnDone.sessionId ?? parentHint;
      const slot = sid ? pool.slots.get(sid) : slotHint;
      if (slot && !slot.promptBusy) {
        settleTurn(sid, turnDone.stopReason, {
          via: "turn_completed",
          promptId: turnDone.promptId,
        });
        return;
      }
    }
    const turnResult = turnResultFromWire(msg);
    if (turnResult) {
      const sid =
        resolveParentSessionId(turnResult.sessionId) ?? turnResult.sessionId ?? parentHint;
      const slot = sid ? pool.slots.get(sid) : slotHint;
      if (slot && !slot.promptBusy && slot.turnHadText) {
        settleTurn(sid, "end_turn", { via: "usage_update" });
        return;
      }
    }
    if (msg.method === "session/update") {
      const rawSid = params.sessionId ?? updateParam.sessionId ?? null;
      handleUpdate(rawSid, params.update ?? params);
      return;
    }
    if (typeof msg.method === "string" && completeMethods.has(msg.method)) {
      const sid = params.sessionId == null ? null : String(params.sessionId);
      settleTurn(sid, String(params.stopReason ?? "end_turn"), {
        via: "complete",
        promptId: params.promptId ?? null,
      });
      return;
    }
    if (msg.method && msg.id != null) {
      handleServerRequest(msg, parentHint);
      return;
    }
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const waiting = pending.get(msg.id);
      if (!waiting) return;
      pending.delete(msg.id);
      if (waiting.timer) clearTimeout(waiting.timer);
      if (msg.error) {
        const err = rec(msg.error);
        waiting.reject(new Error(String(err.message ?? msg.error)));
      } else {
        waiting.resolve(
          msg.result && typeof msg.result === "object" ? (msg.result as Frame) : null,
        );
      }
    }
  }

  function handleServerRequest(msg: Frame, sidHint: string | null | undefined): void {
    const params = rec(msg.params);
    if (msg.method === "session/request_permission") {
      const choice = choosePermissionOption(params.options);
      const selectedOptionId = choice?.optionId ?? null;
      const summary = summarizeAcpWire(msg, {
        completeMethods,
        selectedOptionId,
        selectedOptionKind: choice?.kind ?? null,
      });
      const meta = rec(params._meta);
      const rawSidValue = params.sessionId ?? meta.requestingSessionId ?? sidHint ?? null;
      const rawSid = rawSidValue == null ? null : String(rawSidValue);
      const sid = resolveParentSessionId(rawSid) ?? rawSid;
      const slot = sid ? pool.slots.get(sid) : null;
      if (slot && sid)
        emitFor(sid, { type: "acp_wire", promptBusy: Boolean(slot.promptBusy), ...summary });
      else log("info", "acp-wire-unmapped", JSON.stringify(summary));
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: choice
          ? { outcome: { outcome: "selected", optionId: selectedOptionId } }
          : { outcome: { outcome: "cancelled" } },
      });
      return;
    }
    if (ASK_METHODS.has(String(msg.method))) {
      const rawValue = params.sessionId ?? sidHint ?? null;
      const raw = rawValue == null ? null : String(rawValue);
      const sid = resolveParentSessionId(raw) ?? raw;
      const event: WorkerRecord = {
        type: INTERACTION_REQUEST,
        kind: "question",
        requestId: String(msg.id),
        method: String(msg.method),
        toolCallId: params.toolCallId ?? null,
        questionCount: Array.isArray(params.questions) ? params.questions.length : null,
        declinedWith: ASK_DECLINE_OUTCOME,
      };
      if (sid && pool.slots.has(sid)) emitFor(sid, event);
      else log("warn", "ask-unmapped", JSON.stringify({ method: event.method, sessionId: raw }));
      write({ jsonrpc: "2.0", id: msg.id, result: { outcome: ASK_DECLINE_OUTCOME } });
      return;
    }
    write({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `method not found: ${String(msg.method)}` },
    });
  }

  function handleLine(line: string): void {
    const text = line.replace(/\r$/, "");
    if (!text) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch (error) {
      log("warn", "acp-pool-frame", errorMessage(error));
      return;
    }
    handleMessage(msg);
  }

  return { resolveParentSessionId, handleLine, handleUpdate, settleTurn };
}
