import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isContentUpdate, isTextOpenUpdate, sessionUpdateKind } from "./acp-frames.mjs";
import { HANDSHAKE_MS, STDERR_CAP, acpLoadOrNewSession } from "./acp.mjs";

/**
 * One ACP process, N session slots. Frames route by params.sessionId (via childToParent).
 * No queue inside the pool — agent prompt is fire-and-forget at the harness; relay
 * concurrency stays on queue.maxWorkers.
 */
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
} = {}) {
  if (!kind) throw new Error("acp pool requires kind");
  if (typeof handshake !== "function") throw new Error("acp pool requires handshake");

  const spawn = deps.spawn ?? spawnProcess;
  const maxSessions = Number(deps.maxSessions ?? 3);
  const maxAgeMs = Number(deps.maxAgeMs ?? 4 * 3_600_000);
  const completeMethods = new Set(promptCompleteMethods);
  const id = poolId ?? `pool-${kind}-${randomUUID().slice(0, 8)}`;

  const pool = {
    kind,
    bin,
    pid: null,
    openedAt: 0,
    slots: new Map(),
    childToParent: new Map(),
    maxSessions,
    maxAgeMs,
  };

  const pending = new Map();
  const exitListeners = new Set();
  const globalListeners = new Set();
  let child = null;
  let buffer = "";
  let stderr = "";
  let seq = 0;
  let exited = null;
  let ready = null;
  let supportsClose = false;
  let closed = false;

  function write(record) {
    if (exited || !child?.stdin?.writable) return false;
    child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  function request(method, params = {}, timeoutMs = handshakeMs) {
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

  function notify(method, params = {}) {
    return write({ jsonrpc: "2.0", method, params });
  }

  function emitFor(sessionId, record) {
    const slot = pool.slots.get(sessionId);
    if (slot) {
      for (const listener of slot.listeners) {
        try {
          listener(record);
        } catch (error) {
          log("warn", "acp-pool-listener", String(error?.message ?? error));
        }
      }
    }
    for (const listener of globalListeners) {
      try {
        listener({ sessionId, ...record });
      } catch (error) {
        log("warn", "acp-pool-global", String(error?.message ?? error));
      }
    }
  }

  function resolveParentSessionId(rawId) {
    if (!rawId) return null;
    return pool.childToParent.get(rawId) ?? (pool.slots.has(rawId) ? rawId : null);
  }

  function ensureSlot(sessionId, key = null) {
    let slot = pool.slots.get(sessionId);
    if (!slot) {
      slot = {
        key,
        idleSince: Date.now(),
        promptBusy: false,
        turnOpen: false,
        firstContentAt: null,
        running: false,
        assistantText: "",
        listeners: new Set(),
      };
      pool.slots.set(sessionId, slot);
    } else if (key && !slot.key) {
      slot.key = key;
    }
    return slot;
  }

  function closeAssistantMessage(slot, sessionId, reason) {
    if (!slot.assistantText) return;
    emitFor(sessionId, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: slot.assistantText }], stopReason: reason },
    });
    slot.assistantText = "";
    emitFor(sessionId, { type: "message_start", message: { role: "assistant" } });
  }

  function handleUpdate(sessionId, update) {
    const parentId = resolveParentSessionId(sessionId) ?? sessionId;
    if (!pool.slots.has(parentId) && sessionId && sessionId !== parentId) {
      // Child session update: activity only, no delivery (D-09).
      pool.childToParent.set(sessionId, parentId);
      return;
    }
    const slot = pool.slots.get(parentId);
    if (!slot) return;
    if (!update) return;
    const updateKind = sessionUpdateKind(update);
    // Track child sessions from nested updates when parent is known.
    if (update.sessionId && update.sessionId !== parentId && pool.slots.has(parentId)) {
      pool.childToParent.set(update.sessionId, parentId);
    }
    if (!isContentUpdate(updateKind)) return;
    if (isTextOpenUpdate(updateKind)) {
      const chunk = update.content?.text ?? update.text ?? update.content?.[0]?.text ?? "";
      if (!slot.turnOpen) {
        slot.turnOpen = true;
        slot.firstContentAt = Date.now();
        emitFor(parentId, { type: "turn_start" });
        emitFor(parentId, { type: "message_start", message: { role: "assistant" } });
      }
      if (chunk) {
        slot.assistantText += chunk;
        emitFor(parentId, {
          type: "message_update",
          message: { role: "assistant", content: [{ type: "text", text: slot.assistantText }] },
        });
      }
      return;
    }
    if (updateKind === "tool_call" || updateKind === "tool_call_update") {
      if (updateKind === "tool_call") closeAssistantMessage(slot, parentId, "toolUse");
      if (!slot.turnOpen) {
        slot.turnOpen = true;
        slot.firstContentAt = Date.now();
        emitFor(parentId, { type: "turn_start" });
      }
      emitFor(parentId, { type: "message_update", message: { role: "assistant", content: [] }, tool: update });
      return;
    }
    if (updateKind === "agent_thought_chunk" || updateKind === "plan") {
      if (!slot.turnOpen) {
        slot.turnOpen = true;
        slot.firstContentAt = Date.now();
        emitFor(parentId, { type: "turn_start" });
      }
    }
  }

  function settleTurn(sessionId, stopReason = "end_turn") {
    const parentId = resolveParentSessionId(sessionId) ?? sessionId;
    const slot = pool.slots.get(parentId);
    if (!slot) return;
    const reason = stopReason === "cancelled" || stopReason === "cancel" ? "aborted" : stopReason === "end_turn" ? "stop" : stopReason;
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
    slot.assistantText = "";
    emitFor(parentId, { type: "agent_settled", stopReason: reason });
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.method === "session/request_permission" && msg.id != null) {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: { outcome: "selected", optionId: "allow-always" } },
      });
      return;
    }
    if (msg.method === "session/update") {
      const sid = msg.params?.sessionId ?? msg.params?.update?.sessionId ?? null;
      handleUpdate(sid, msg.params?.update ?? msg.params);
      return;
    }
    if (msg.method && completeMethods.has(msg.method)) {
      const sid = msg.params?.sessionId ?? null;
      settleTurn(sid, msg.params?.stopReason ?? "end_turn");
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      const waiting = pending.get(msg.id);
      pending.delete(msg.id);
      if (waiting.timer) clearTimeout(waiting.timer);
      if (msg.error) waiting.reject(new Error(String(msg.error.message ?? msg.error)));
      else waiting.resolve(msg.result ?? null);
    }
  }

  function handleLine(line) {
    const text = line.replace(/\r$/, "");
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (error) {
      log("warn", "acp-pool-frame", String(error?.message ?? error));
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
    child.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_CAP);
    });
    child.stdin?.on?.("error", (error) => log("warn", "acp-pool-stdin", String(error?.message ?? error)));
    child.on("error", (error) => log("warn", "acp-pool-spawn", String(error?.message ?? error)));
    child.on("exit", (code, signal) => {
      exited = { code, signal };
      for (const [, waiting] of pending) {
        if (waiting.timer) clearTimeout(waiting.timer);
        waiting.reject(new Error(`acp-exit ${code ?? signal ?? ""}`.trim()));
      }
      pending.clear();
      for (const listener of [...exitListeners]) listener(exited);
    });
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk) => {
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
      // Handshake may return capabilities; session open is separate.
      if (result && typeof result === "object") {
        supportsClose = Boolean(result.sessionCapabilities?.close ?? result.capabilities?.close);
      }
      return true;
    })();
    return ready;
  }

  async function open({ resumeSessionId = null, key = null } = {}) {
    if (pool.slots.size >= maxSessions && !resumeSessionId) {
      throw new Error(`acp-pool-full maxSessions=${maxSessions}`);
    }
    await ensureProcess();
    // If resuming an already-open slot, reuse.
    if (resumeSessionId && pool.slots.has(resumeSessionId)) {
      const slot = pool.slots.get(resumeSessionId);
      if (key) slot.key = key;
      slot.idleSince = Date.now();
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
        log("warn", "acp-pool-load", String(error?.message ?? error));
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
    ensureSlot(sessionId, key);
    if (byKey && key) byKey.set(key, { poolId: id, sessionId });
    return { sessionId, poolId: id };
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
    get childToParent() {
      return pool.childToParent;
    },
    exited: () => exited,
    stderrTail: (limit = 1024) => stderr.slice(-limit),
    open,
    async prompt({ sessionId, text }) {
      await ensureProcess();
      const slot = pool.slots.get(sessionId);
      if (!slot) throw new Error(`acp-pool unknown session ${sessionId}`);
      slot.assistantText = "";
      slot.turnOpen = false;
      slot.firstContentAt = null;
      slot.promptBusy = true;
      slot.running = true;
      slot.idleSince = null;
      emitFor(sessionId, { type: "turn_waiting" });
      const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: String(text ?? "") }] }, 0);
      const stopReason = result?.stopReason ?? result?.stop_reason ?? "end_turn";
      settleTurn(sessionId, stopReason);
      return "started";
    },
    async steer({ sessionId, text }) {
      await ensureProcess();
      const slot = pool.slots.get(sessionId);
      if (!slot) throw new Error(`acp-pool unknown session ${sessionId}`);
      if (!slot.promptBusy) {
        await request("session/prompt", { sessionId, prompt: [{ type: "text", text: String(text ?? "") }] }, 0);
        return "started";
      }
      log("warn", "steer-degraded", sessionId);
      request("session/prompt", { sessionId, prompt: [{ type: "text", text: String(text ?? "") }] }, 0).catch((error) =>
        log("warn", "steer-queue", String(error?.message ?? error)),
      );
      return "queued";
    },
    async abort({ sessionId }) {
      notify("session/cancel", { sessionId });
      settleTurn(sessionId, "cancelled");
      return { ok: true };
    },
    async state({ sessionId } = {}) {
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
    closeSession(sessionId) {
      const slot = pool.slots.get(sessionId);
      if (!slot) return;
      if (byKey && slot.key) byKey.delete(slot.key);
      for (const [childId, parentId] of [...pool.childToParent.entries()]) {
        if (parentId === sessionId || childId === sessionId) pool.childToParent.delete(childId);
      }
      if (supportsClose) {
        try {
          notify("session/close", { sessionId });
        } catch {}
      }
      pool.slots.delete(sessionId);
    },
    busy() {
      return [...pool.slots.values()].some((s) => s.running || s.promptBusy);
    },
    recycle() {
      for (const sid of [...pool.slots.keys()]) api.closeSession(sid);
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
      await new Promise((resolve) => {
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
    onEvent(sessionId, fn) {
      if (typeof sessionId === "function") {
        globalListeners.add(sessionId);
        return () => globalListeners.delete(sessionId);
      }
      const slot = pool.slots.get(sessionId) ?? ensureSlot(sessionId);
      slot.listeners.add(fn);
      return () => slot.listeners.delete(fn);
    },
    onExit(fn) {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    },
    /** Worker-shaped facade for one slot so core can keep acquireWorker semantics. */
    sessionWorker(sessionId, key = null) {
      const slot = ensureSlot(sessionId, key);
      return {
        mode: "acp",
        kind,
        pid: pool.pid,
        poolId: id,
        acpSessionId: sessionId,
        session: key,
        exited: () => exited,
        kill: (signal) => child?.kill(signal),
        stderrTail: (limit) => api.stderrTail(limit),
        command: async () => ({ sessionId }),
        onEvent: (listener) => api.onEvent(sessionId, listener),
        onExit: (listener) => api.onExit(listener),
        state: async () => api.state({ sessionId }),
        prompt: async ({ text }) => api.prompt({ sessionId, text }),
        steer: async ({ text }) => api.steer({ sessionId, text }),
        abort: async () => api.abort({ sessionId }),
        close: async () => {
          api.closeSession(sessionId);
        },
      };
    },
  };

  return api;
}

/** Build a grok-configured ACP pool. */
export function createGrokPool(opts = {}) {
  return createAcpPool({
    ...opts,
    kind: "grok",
    bin: opts.bin ?? "grok",
    defaultArgs: opts.defaultArgs ?? ["--no-auto-update", "agent", "--always-approve", "stdio"],
    promptCompleteMethods: opts.promptCompleteMethods ?? ["session/prompt_complete", "_x.ai/session/prompt_complete"],
    handshake:
      opts.handshake ??
      (async ({ request, log, cwd }) => {
        const init = await request("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        });
        await request("authenticate", { methodId: "cached_token", _meta: { headless: true } }).catch((error) => {
          log("warn", "acp-auth", String(error?.message ?? error));
          return null;
        });
        return init;
      }),
  });
}

/** Build an opencode-configured ACP pool. */
export function createOpencodePool(opts = {}) {
  return createAcpPool({
    ...opts,
    kind: "opencode",
    bin: opts.bin ?? "opencode",
    defaultArgs: opts.defaultArgs ?? ["acp"],
    handshake:
      opts.handshake ??
      (async ({ request, notify, log, cwd }) => {
        const init = await request("initialize", {
          protocolVersion: 1,
          clientInfo: { name: "agent-relay", version: "0" },
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        });
        notify("initialized", {});
        await request("authenticate", { methodId: "opencode-login" }).catch((error) => {
          log("warn", "acp-auth", String(error?.message ?? error));
          return null;
        });
        return init;
      }),
  });
}

export { acpLoadOrNewSession, HANDSHAKE_MS, STDERR_CAP };
