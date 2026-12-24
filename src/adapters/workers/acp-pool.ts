import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import { HANDSHAKE_MS, STDERR_CAP, acpLoadOrNewSession, contentOf } from "./acp.ts";
import { ASK_DECLINE_OUTCOME, ASK_METHODS, INTERACTION_REQUEST } from "./contract.ts";

/**
 * One ACP process, N session slots. Frames route by params.sessionId (via childToParent).
 * No queue inside the pool — agent prompt is fire-and-forget at the harness; relay
 * concurrency stays on queue.maxWorkers.
 */
type PoolSlot = {
  key: any;
  idleSince: number | null;
  promptBusy: boolean;
  turnOpen: boolean;
  firstContentAt: number | null;
  lastActivityAt: number | null;
  running: boolean;
  wake: boolean;
  assistantText: string;
  turnHadText: boolean;
  claimedAt?: number | null;
  listeners: Set<(record: any) => void>;
  settleWaiters: Set<() => void>;
};

type PoolHandshakeApi = {
  request: (method: string, params?: Record<string, any>, timeoutMs?: number) => Promise<any>;
  notify: (method: string, params?: Record<string, any>) => boolean;
  log: (...args: any[]) => void;
  cwd: string;
  resumeSessionId: any;
  setSessionId: (id: any) => void;
  pool?: boolean;
};

export function createAcpPool({
  kind,
  bin,
  session: _legacySession = null,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  handshakeMs = HANDSHAKE_MS,
  args = null,
  defaultArgs,
  handshake,
  promptCompleteMethods = ["session/prompt_complete"],
  /** External byKey map shared across pools (key → { poolId, sessionId }). */
  byKey = null,
  poolId = null,
}: {
  kind: string;
  bin: string;
  session?: any;
  cwd?: string;
  env?: Record<string, string>;
  log?: (...args: any[]) => void;
  deps?: { spawn?: typeof spawnProcess; maxSessions?: number; maxAgeMs?: number } & Record<string, any>;
  handshakeMs?: number;
  args?: string[] | null;
  defaultArgs: string[];
  handshake: (api: PoolHandshakeApi) => Promise<any>;
  promptCompleteMethods?: string[];
  byKey?: Map<string, { poolId: string; sessionId: string }> | null;
  poolId?: string | null;
}) {
  if (!kind) throw new Error("acp pool requires kind");
  if (typeof handshake !== "function") throw new Error("acp pool requires handshake");

  const spawn = deps.spawn ?? spawnProcess;
  const maxSessions = Number(deps.maxSessions ?? 3);
  const maxAgeMs = Number(deps.maxAgeMs ?? 4 * 3_600_000);
  /** A slot between open() and prompt() belongs to this acquire, not to recycling. */
  const CLAIM_TTL_MS = 60_000;
  const completeMethods = new Set(promptCompleteMethods);
  const id = poolId ?? `pool-${kind}-${randomUUID().slice(0, 8)}`;

  const pool: { kind: string; bin: string; pid: number | null; openedAt: number; slots: Map<string, PoolSlot>; childToParent: Map<string, string>; maxSessions: number; maxAgeMs: number } = {
    kind,
    bin,
    pid: null,
    openedAt: 0,
    slots: new Map<string, PoolSlot>(),
    childToParent: new Map<string, string>(),
    maxSessions,
    maxAgeMs,
  };

  const pending = new Map<number, { resolve: (value: any) => void; reject: (reason: any) => void; timer: ReturnType<typeof setTimeout> | null; method: string }>();
  /** One warning per (session, reason): a drop storm must not become a log storm. */
  const droppedOnce = new Map<string, Set<string>>();
  const exitListeners = new Set<(exited: any) => void>();
  const globalListeners = new Set<(record: any) => void>();
  let child: ReturnType<typeof spawnProcess> | null = null;
  let buffer = "";
  let stderr = "";
  let seq = 0;
  let exited: { code: number | null; signal: string | null } | null = null;
  let ready: Promise<boolean> | null = null;
  let supportsClose = false;
  let steeringSupported = false;
  let closed = false;
  let pendingOpens = 0;

  function write(record: any): boolean {
    if (exited || !child?.stdin?.writable) return false;
    child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  function request(method: string, params: Record<string, any> = {}, timeoutMs: number = handshakeMs): Promise<any> {
    if (exited) return Promise.reject(new Error(`acp-exit ${exited.code ?? exited.signal ?? ""}`.trim()));
    const reqId = (seq += 1);
    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
    return new Promise((resolve, reject) => {
      const timer = bounded
        ? setTimeout(() => {
            pending.delete(reqId);
            reject(new Error(`acp-timeout ${method}`));
          }, timeoutMs)
        : null;
      pending.set(reqId, { resolve, reject, timer, method });
      if (!write({ jsonrpc: "2.0", id: reqId, method, params })) {
        if (timer) clearTimeout(timer);
        pending.delete(reqId);
        reject(new Error("acp-stdin-closed"));
      }
    });
  }

  function notify(method: string, params: Record<string, any> = {}): boolean {
    return write({ jsonrpc: "2.0", method, params });
  }

  function emitFor(sessionId: any, record: any): void {
    const slot = pool.slots.get(sessionId);
    if (slot) {
      for (const listener of slot.listeners) {
        try {
          listener(record);
        } catch (error) {
          log("warn", "acp-pool-listener", String(error instanceof Error ? error.message : error));
        }
      }
    }
    for (const listener of globalListeners) {
      try {
        listener({ sessionId, ...record });
      } catch (error) {
        log("warn", "acp-pool-global", String(error instanceof Error ? error.message : error));
      }
    }
  }

  function resolveParentSessionId(rawId: any): string | null {
    if (!rawId) return null;
    return pool.childToParent.get(rawId) ?? (pool.slots.has(rawId) ? rawId : null);
  }

  function ensureSlot(sessionId: string, key: any = null): PoolSlot {
    let slot = pool.slots.get(sessionId);
    if (!slot) {
      slot = {
        key,
        idleSince: Date.now(),
        promptBusy: false,
        turnOpen: false,
        firstContentAt: null,
        lastActivityAt: null,
        running: false,
        wake: false,
        assistantText: "",
        turnHadText: false,
        listeners: new Set<(record: any) => void>(),
        /** Resolved when the slot settles (terminal, cancel, or process exit). */
        settleWaiters: new Set<() => void>(),
      };
      pool.slots.set(sessionId, slot);
    } else if (key && !slot.key) {
      slot.key = key;
    }
    return slot;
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

  function ensureProcess() {
    if (ready) return ready;
    if (closed) return Promise.reject(new Error("acp-pool-closed"));
    child = spawn(bin, args ?? defaultArgs, {
      cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    pool.pid = child.pid ?? null;
    pool.openedAt = Date.now();
    exited = null;

    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk: any) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_CAP);
    });
    child.stdin?.on?.("error", (error: any) => log("warn", "acp-pool-stdin", String(error instanceof Error ? error.message : error)));
    child.on("error", (error: any) => log("warn", "acp-pool-spawn", String(error instanceof Error ? error.message : error)));
    child.on("exit", (code: number | null, signal: string | null) => {
      exited = { code, signal };
      for (const [, waiting] of pending) {
        if (waiting.timer) clearTimeout(waiting.timer);
        waiting.reject(new Error(`acp-exit ${code ?? signal ?? ""}`.trim()));
      }
      pending.clear();
      for (const listener of [...exitListeners]) listener(exited);
    });
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk: any) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        handleLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
      }
    });

    ready = (async () => {
      const result = await handshake({
        request,
        notify,
        log,
        cwd: cwd ?? process.cwd(),
        resumeSessionId: null,
        setSessionId: () => {},
        pool: true,
      });
      // Handshake may return the initialize result; capabilities live under agentCapabilities.
      if (result && typeof result === "object") {
        const caps = result.agentCapabilities ?? result;
        supportsClose = Boolean(caps?.sessionCapabilities?.close ?? result.sessionCapabilities?.close);
        steeringSupported = Boolean(result?._meta?.steering?.supported);
      }
      return true;
    })();
    return ready;
  }

  async function open({ resumeSessionId = null, key = null }: { resumeSessionId?: any; key?: any } = {}) {
    pendingOpens += 1;
    try {
      if (pool.slots.size >= maxSessions && !resumeSessionId) {
        throw new Error(`acp-pool-full maxSessions=${maxSessions}`);
      }
      await ensureProcess();
      // If resuming an already-open slot, reuse.
      if (resumeSessionId && pool.slots.has(resumeSessionId)) {
        const slot = pool.slots.get(resumeSessionId)!;
        if (key) slot.key = key;
        slot.idleSince = Date.now();
        slot.claimedAt = Date.now();
        if (byKey && key) byKey.set(key, { poolId: id, sessionId: resumeSessionId });
        return { sessionId: resumeSessionId, poolId: id };
      }
      let sessionId = null;
      if (resumeSessionId) {
        const loaded = await request("session/load", {
          cwd: cwd ?? process.cwd(),
          sessionId: resumeSessionId,
          mcpServers: [],
        }).catch((error) => {
          log("warn", "acp-pool-load", String(error instanceof Error ? error.message : error));
          return null;
        });
        if (loaded && !loaded.error) {
          sessionId = loaded.sessionId ?? loaded.session?.sessionId ?? resumeSessionId;
        } else {
          log("warn", "acp-pool-load-fallback-new", resumeSessionId);
        }
      }
      if (!sessionId) {
        // Prefer harness-specific session/new via handshake helper shape.
        const created = await request("session/new", {
          cwd: cwd ?? process.cwd(),
          mcpServers: [],
          ...(kind === "grok" ? { _meta: { yoloMode: true } } : {}),
        });
        sessionId = created?.sessionId ?? created?.session?.sessionId ?? null;
      }
      if (!sessionId) throw new Error("acp pool open returned no sessionId");
      ensureSlot(sessionId, key).claimedAt = Date.now();
      if (byKey && key) byKey.set(key, { poolId: id, sessionId });
      return { sessionId, poolId: id };
    } finally {
      pendingOpens -= 1;
    }
  }

  const api = {
    id,
    kind,
    get pid() {
      return pool.pid;
    },
    get slots() {
      return pool.slots;
    },
    get openedAt() {
      return pool.openedAt;
    },
    get maxAgeMs() {
      return pool.maxAgeMs;
    },
    get maxSessions() {
      return pool.maxSessions;
    },
    get supportsClose() {
      return supportsClose;
    },
    /** True when the harness advertises `_meta.steering` (opencode does). */
    get supportsSteering() {
      return steeringSupported;
    },
    get bin() {
      return pool.bin;
    },
    get childToParent() {
      return pool.childToParent;
    },
    exited: () => exited,
    stderrTail: (limit: number = 1024) => stderr.slice(-limit),
    open,
    async prompt({ sessionId, text, images }: { sessionId: string; text: string; images?: any[] }) {
      await ensureProcess();
      const slot = pool.slots.get(sessionId);
      if (!slot) throw new Error(`acp-pool unknown session ${sessionId}`);
      slot.claimedAt = null;
      slot.assistantText = "";
      slot.turnOpen = false;
      slot.firstContentAt = null;
      slot.turnHadText = false;
      slot.promptBusy = true;
      slot.running = true;
      slot.idleSince = null;
      emitFor(sessionId, { type: "turn_waiting" });
      const result = await request("session/prompt", { sessionId, prompt: contentOf(text, images) }, 0);
      const stopReason = result?.stopReason ?? result?.stop_reason ?? "end_turn";
      settleTurn(sessionId, stopReason, { via: "rpc", promptId: result?._meta?.promptId ?? null });
      return "started";
    },
    async steer({ sessionId, text, images }: { sessionId: string; text: string; images?: any[] }) {
      await ensureProcess();
      const slot = pool.slots.get(sessionId);
      if (!slot) throw new Error(`acp-pool unknown session ${sessionId}`);
      if (!slot.promptBusy) {
        await request("session/prompt", { sessionId, prompt: contentOf(text, images) }, 0);
        return "started";
      }
      const prompt = contentOf(text, images);
      if (steeringSupported) {
        // Non-standard extension opencode advertises in `_meta.steering`.
        const result = await request("_session/steering", { sessionId, prompt }, 30_000);
        return result?.outcome === "injected" ? "steered" : null;
      }
      // ACP v1 allows one active prompt per session: a second `session/prompt` is
      // refused, not queued. Return null so core cancels or queues instead of
      // recording a delivery that never happened.
      log("warn", "steer-degraded", sessionId);
      return null;
    },
    /** Cancel notification only: the turn settles when the agent sends its terminal. */
    cancelSession(sessionId: string) {
      notify("session/cancel", { sessionId });
      return { ok: true };
    },
    waitSettled(sessionId: string, timeoutMs: number = 30_000) {
      const slot = pool.slots.get(sessionId);
      if (!slot) return Promise.resolve(true);
      if (!slot.running && !slot.promptBusy) return Promise.resolve(true);
      return new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          slot.settleWaiters.delete(done);
          resolve(true);
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          slot.settleWaiters.delete(done);
          resolve(false);
        }, Math.max(1, timeoutMs));
        timer.unref?.();
        slot.settleWaiters.add(done);
      });
    },
    hasOtherRunning(sessionId: string): boolean {
      return [...pool.slots.entries()].some(([sid, slot]) => sid !== sessionId && (slot.running || slot.promptBusy || slot.wake));
    },
    async state({ sessionId }: { sessionId?: any } = {}) {
      await ensureProcess();
      if (!sessionId) return { poolId: id, pid: pool.pid, slots: pool.slots.size };
      const slot = pool.slots.get(sessionId);
      return {
        sessionId,
        poolId: id,
        isStreaming: Boolean(slot?.promptBusy),
        messageCount: 0,
        pendingMessageCount: 0,
      };
    },
    async closeSession(sessionId: string) {
      const slot = pool.slots.get(sessionId);
      if (!slot) return { sessionId, closed: false, supported: supportsClose };
      if (byKey && slot.key) byKey.delete(slot.key);
      for (const [childId, parentId] of [...pool.childToParent.entries()]) {
        if (parentId === sessionId || childId === sessionId) pool.childToParent.delete(childId);
      }
      let closed = false;
      if (supportsClose) {
        // session/close is a JSON-RPC request in ACP: wait for the agent before dropping the slot.
        closed = await request("session/close", { sessionId }, 5_000)
          .then(() => true)
          .catch((error) => {
            log("warn", "acp-pool-close", String(error instanceof Error ? error.message : error));
            return false;
          });
      }
      pool.slots.delete(sessionId);
      return { sessionId, closed, supported: supportsClose };
    },
    setWakeBusy(sessionId: string, busy: any): void {
      const slot = pool.slots.get(sessionId);
      if (slot) slot.wake = Boolean(busy);
    },
    busy() {
      if (pendingOpens > 0) return true;
      return [...pool.slots.values()].some(
        (slot) =>
          slot.running ||
          slot.promptBusy ||
          slot.wake ||
          Boolean(slot.claimedAt && Date.now() - slot.claimedAt < CLAIM_TTL_MS),
      );
    },
    async recycle() {
      for (const sid of [...pool.slots.keys()]) await api.closeSession(sid);
      return api.close();
    },
    async close() {
      closed = true;
      if (exited || !child) {
        ready = null;
        child = null;
        pool.pid = null;
        return;
      }
      try {
        child.stdin?.end();
      } catch {}
      try {
        child.kill("SIGTERM");
      } catch {}
      await new Promise<void>((resolve) => {
        if (exited) return resolve();
        const timer = setTimeout(resolve, 5_000);
        exitListeners.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      ready = null;
      child = null;
      pool.pid = null;
    },
    onEvent(sessionId: string | ((record: any) => void), fn: (record: any) => void) {
      if (typeof sessionId === "function") {
        globalListeners.add(sessionId);
        return () => globalListeners.delete(sessionId);
      }
      const slot = pool.slots.get(sessionId) ?? ensureSlot(sessionId);
      slot.listeners.add(fn);
      return () => slot.listeners.delete(fn);
    },
    onExit(fn: (exited: any) => void) {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    },
    /** Worker-shaped facade for one slot so core can keep acquireWorker semantics. */
    sessionWorker(sessionId: string, key: any = null) {
      ensureSlot(sessionId, key);
      return {
        mode: "acp",
        /** `native` when the harness advertises `_meta.steering`; `none` means ACP refuses a second prompt. */
        get steerMode() {
          return api.supportsSteering ? "native" : "none";
        },
        kind,
        pid: pool.pid,
        poolId: id,
        acpSessionId: sessionId,
        session: key,
        exited: () => exited,
        kill: (signal: string) => child?.kill(signal as NodeJS.Signals),
        stderrTail: (limit: number) => api.stderrTail(limit),
        command: async () => ({ sessionId }),
        onEvent: (listener: (record: any) => void) => api.onEvent(sessionId, listener),
        onExit: (listener: (exited: any) => void) => api.onExit(listener),
        state: async () => api.state({ sessionId }),
        prompt: async ({ text, images }: { text: string; images?: any[] }) => api.prompt({ sessionId, text, images }),
        steer: async ({ text, images }: { text: string; images?: any[] }) => api.steer({ sessionId, text, images }),
        abort: async () => {
          api.cancelSession(sessionId);
          // Wait for the cancelled turn to answer; a new prompt before that is refused.
          await api.waitSettled(sessionId, 10_000);
          return { ok: true };
        },
        waitSettled: (timeoutMs: number) => api.waitSettled(sessionId, timeoutMs),
        hasOtherRunning: () => api.hasOtherRunning(sessionId),
        setWakeBusy: (busy: any) => api.setWakeBusy(sessionId, busy),
        close: async () => {
          await api.closeSession(sessionId);
        },
      };
    },
  };

  return api;
}

/** Build a grok-configured ACP pool. */
export function createGrokPool(opts: Record<string, any> = {}) {
  return createAcpPool({
    ...opts,
    kind: "grok",
    bin: opts.bin ?? "grok",
    defaultArgs: opts.defaultArgs ?? ["--no-auto-update", "agent", "--always-approve", "stdio"],
    promptCompleteMethods: opts.promptCompleteMethods ?? ["session/prompt_complete", "_x.ai/session/prompt_complete"],
    handshake:
      opts.handshake ??
      (async ({ request, log }) => {
        const init = await request("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        });
        await request("authenticate", { methodId: "cached_token", _meta: { headless: true } }).catch((error: any) => {
          log("warn", "acp-auth", String(error instanceof Error ? error.message : error));
          return null;
        });
        return init;
      }),
  });
}

export { acpLoadOrNewSession, HANDSHAKE_MS, STDERR_CAP };
