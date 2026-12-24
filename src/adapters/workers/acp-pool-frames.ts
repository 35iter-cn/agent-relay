import type { PoolSlot } from "./acp-pool-types.ts";
import { INTERACTION_REQUEST } from "../../application/contracts/workers.ts";
import { choosePermissionOption, isContentUpdate, isTextOpenUpdate, sessionUpdateKind, shouldJournalAcpWire, summarizeAcpWire, turnCompletedFromWire, turnResultFromWire } from "./acp-frames.ts";
import { ASK_DECLINE_OUTCOME, ASK_METHODS } from "./contract.ts";

export function createAcpPoolFrames(ctx: any) {
  const { pool, completeMethods, pending, write, emitFor, log, droppedOnce } = ctx;

function resolveParentSessionId(rawId: any): string | null {
  if (!rawId) return null;
  return pool.childToParent.get(rawId) ?? (pool.slots.has(rawId) ? rawId : null);
}

function closeAssistantMessage(slot: PoolSlot, sessionId: string, reason: string): void {
  if (!slot.assistantText) return;
  emitFor(sessionId, {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: slot.assistantText }], stopReason: reason },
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

/**
 * A frame nobody can attribute is thrown away. That is deliberate for subagent narration,
 * but it is also the only silent path a whole answer can disappear through, so the first
 * one per session says so out loud — at debug level this was invisible in production.
 */
function dropFrame(sessionId: any, kind: any, reason: string): void {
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

/**
 * Child-session frames are activity only: they must not be merged into the parent's
 * assistant text (subagent narration is not the answer) and must not be delivered on
 * their own. Unmapped child ids cannot be attributed, so they are logged and dropped.
 */
function handleUpdate(sessionId: any, update: any): void {
  if (!update) return;
  const mappedParent = sessionId ? pool.childToParent.get(sessionId) : null;
  if (mappedParent) {
    touchActivity(mappedParent);
    return;
  }
  const slot = sessionId ? pool.slots.get(sessionId) : null;
  // Some agents nest the child id inside the update while params.sessionId is the parent.
  if (slot && update.sessionId && update.sessionId !== sessionId) {
    pool.childToParent.set(update.sessionId, sessionId);
    touchActivity(sessionId);
    return;
  }
  if (!slot) {
    dropFrame(sessionId, sessionUpdateKind(update), "unknown-session");
    return;
  }
  const updateKind = sessionUpdateKind(update);
  if (!isContentUpdate(updateKind)) return;
  if (isTextOpenUpdate(updateKind)) {
    const chunk = update.content?.text ?? update.text ?? update.content?.[0]?.text ?? "";
    if (!slot.turnOpen) {
      slot.turnOpen = true;
      slot.firstContentAt = Date.now();
      emitFor(sessionId, { type: "turn_start" });
      emitFor(sessionId, { type: "message_start", message: { role: "assistant" } });
    }
    if (chunk) {
      slot.assistantText += chunk;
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
    emitFor(sessionId, { type: "message_update", message: { role: "assistant", content: [] }, tool: update });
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

function settleTurn(sessionId: any, stopReason: string = "end_turn", detail: { via?: any; promptId?: any } = {}): void {
  const parentId = resolveParentSessionId(sessionId) ?? sessionId;
  const slot = pool.slots.get(parentId);
  if (!slot) return;
  const reason = stopReason === "cancelled" || stopReason === "cancel" ? "aborted" : stopReason === "end_turn" ? "stop" : stopReason;
  const chars = slot.assistantText.length;
  if (slot.assistantText) {
    emitFor(parentId, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: slot.assistantText }], stopReason: reason },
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
  // chars/via/promptId travel with the terminal so a silent round can be audited after
  // the fact: 0 chars over the complete path means the harness never put text on the wire.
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

function handleMessage(msg: any): void {
  if (!msg || typeof msg !== "object") return;
  const sidHint = msg.params?.sessionId ?? msg.params?.update?.sessionId ?? null;
  const parentHint = resolveParentSessionId(sidHint) ?? sidHint;
  const slotHint = parentHint ? pool.slots.get(parentHint) : null;
  // No in-flight prompt ⇒ auto-wake / idle. Journal vendor+terminal frames only.
  if (!slotHint?.promptBusy && shouldJournalAcpWire(msg) && msg.method !== "session/request_permission") {
    const target = parentHint && pool.slots.has(parentHint) ? parentHint : [...pool.slots.keys()][0] ?? null;
    if (target) {
      emitFor(target, {
        type: "acp_wire",
        promptBusy: false,
        ...summarizeAcpWire(msg, { completeMethods }),
      });
    } else {
      log("info", "acp-wire-unmapped", JSON.stringify(summarizeAcpWire(msg, { completeMethods })));
    }
  }
  // Host auto-wake terminal: _x.ai/session_notification { sessionUpdate: turn_completed }.
  // Skip when a client prompt is in flight so prompt RPC / prompt_complete remain authoritative.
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
  // Claude ACP parallel path: the same cost-bearing usage_update settles an idle slot.
  const turnResult = turnResultFromWire(msg);
  if (turnResult) {
    const sid = resolveParentSessionId(turnResult.sessionId) ?? turnResult.sessionId ?? parentHint;
    const slot = sid ? pool.slots.get(sid) : slotHint;
    if (slot && !slot.promptBusy && slot.turnHadText) {
      settleTurn(sid, "end_turn", { via: "usage_update" });
      return;
    }
  }
  if (msg.method === "session/update") {
    const sid = msg.params?.sessionId ?? msg.params?.update?.sessionId ?? null;
    handleUpdate(sid, msg.params?.update ?? msg.params);
    return;
  }
  if (msg.method && completeMethods.has(msg.method)) {
    const sid = msg.params?.sessionId ?? null;
    settleTurn(sid, msg.params?.stopReason ?? "end_turn", {
      via: "complete",
      promptId: msg.params?.promptId ?? null,
    });
    return;
  }
  // Anything else that carries a method is a request or an unknown notification. A
  // request must be answered here: falling through to the pending table by id would
  // both leave the harness waiting and resolve one of our own requests with its params.
  if (msg.method && msg.id != null) {
    handleServerRequest(msg, parentHint);
    return;
  }
  if (msg.id != null && pending.has(msg.id)) {
    const waiting = pending.get(msg.id);
    if (!waiting) return;
    pending.delete(msg.id);
    if (waiting.timer) clearTimeout(waiting.timer);
    if (msg.error) waiting.reject(new Error(String(msg.error.message ?? msg.error)));
    else waiting.resolve(msg.result ?? null);
  }
}

/**
 * Every server→client request gets an answer. Permission chooses an allow option from
 * the harness's own list, never a hardcoded id; an ask is closed with a terminal outcome
 * and reported so the kernel can put the question in its own words; anything else is
 * refused by name.
 */
function handleServerRequest(msg: any, sidHint: any): void {
  if (msg.method === "session/request_permission") {
    const choice = choosePermissionOption(msg.params?.options);
    const selectedOptionId = choice?.optionId ?? null;
    const summary = summarizeAcpWire(msg, {
      completeMethods,
      selectedOptionId,
      selectedOptionKind: choice?.kind ?? null,
    });
    const rawSid = msg.params?.sessionId ?? msg.params?._meta?.requestingSessionId ?? sidHint ?? null;
    const sid = resolveParentSessionId(rawSid) ?? rawSid;
    const slot = sid ? pool.slots.get(sid) : null;
    if (slot) emitFor(sid, { type: "acp_wire", promptBusy: Boolean(slot.promptBusy), ...summary });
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
    const raw = msg.params?.sessionId ?? sidHint ?? null;
    const sid = resolveParentSessionId(raw) ?? raw;
    const event = {
      type: INTERACTION_REQUEST,
      kind: "question",
      requestId: String(msg.id),
      method: String(msg.method),
      toolCallId: msg.params?.toolCallId ?? null,
      questionCount: Array.isArray(msg.params?.questions) ? msg.params.questions.length : null,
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
    error: { code: -32601, message: `method not found: ${msg.method}` },
  });
}

function handleLine(line: string): void {
  const text = line.replace(/\r$/, "");
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch (error) {
    log("warn", "acp-pool-frame", String(error instanceof Error ? error.message : error));
    return;
  }
  handleMessage(msg);
}

  return { resolveParentSessionId, handleLine, handleUpdate, settleTurn };
}
