import { spawn as spawnProcess } from "node:child_process";

export const HANDSHAKE_MS = 30_000;
export const STDERR_CAP = 8 * 1024;

/**
 * Grok ACP worker: `grok agent --always-approve stdio`.
 * Translates session/update into the Pi-shaped events core already understands.
 * Cancel = notification `session/cancel` (no id). Steer mid-turn is degraded (queued).
 */
export function createGrokWorker({
  bin = "grok",
  session,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  handshakeMs = HANDSHAKE_MS,
  args = null,
  /** Prior ACP session id to `session/load`; omit to `session/new`. */
  resumeSessionId = null,
} = {}) {
  const spawn = deps.spawn ?? spawnProcess;
  const child = spawn(bin, args ?? ["--no-auto-update", "agent", "--always-approve", "stdio"], {
    cwd,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  const pending = new Map();
  const eventListeners = new Set();
  const exitListeners = new Set();
  let buffer = "";
  let stderr = "";
  let seq = 0;
  let exited = null;
  let sessionId = null;
  let ready = null;
  let assistantText = "";
  let turnOpen = false;
  let promptBusy = false;
  let steerDegraded = 0;

  function write(record) {
    if (exited || !child.stdin?.writable) return false;
    child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  function emit(record) {
    for (const listener of eventListeners) {
      try {
        listener(record);
      } catch (error) {
        log("warn", "acp-listener", String(error?.message ?? error));
      }
    }
  }

  /**
   * @param {number | null | undefined} timeoutMs handshake default; `0` / `Infinity` / `null` = no wall clock
   *   (conversation rounds already have stall + `turn.roundMaxMs` budget — same contract as pre-multi-bot pi RPC).
   */
  function request(method, params = {}, timeoutMs = handshakeMs) {
    if (exited) return Promise.reject(new Error(`acp-exit ${exited.code ?? exited.signal ?? ""}`.trim()));
    const id = (seq += 1);
    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
    return new Promise((resolve, reject) => {
      const timer = bounded
        ? setTimeout(() => {
            pending.delete(id);
            reject(new Error(`acp-timeout ${method}`));
          }, timeoutMs)
        : null;
      pending.set(id, { resolve, reject, timer, method });
      if (!write({ jsonrpc: "2.0", id, method, params })) {
        if (timer) clearTimeout(timer);
        pending.delete(id);
        reject(new Error("acp-stdin-closed"));
      }
    });
  }

  function notify(method, params = {}) {
    return write({ jsonrpc: "2.0", method, params });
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
      handleUpdate(msg.params?.update ?? msg.params);
      return;
    }
    if (msg.method === "_x.ai/session/prompt_complete" || msg.method === "session/prompt_complete") {
      settleTurn(msg.params?.stopReason ?? "end_turn");
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      const waiting = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(waiting.timer);
      if (msg.error) waiting.reject(new Error(String(msg.error.message ?? msg.error)));
      else waiting.resolve(msg.result ?? null);
    }
  }

  /**
   * One assistant message = the text streamed before the next tool call, or before the turn ends.
   * Closing it on the tool-call boundary reproduces Pi's `stopReason: toolUse`, which core drops:
   * only the closing message of a turn reaches Slack.
   */
  function closeAssistantMessage(reason) {
    if (!assistantText) return;
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: assistantText }], stopReason: reason } });
    assistantText = "";
    emit({ type: "message_start", message: { role: "assistant" } });
  }

  function handleUpdate(update) {
    if (!update) return;
    const kind = update.sessionUpdate ?? update.kind ?? update.type ?? null;
    if (kind === "agent_message_chunk" || kind === "agent_message" || kind === "message") {
      const chunk = update.content?.text ?? update.text ?? update.content?.[0]?.text ?? "";
      if (!turnOpen) {
        turnOpen = true;
        emit({ type: "turn_start" });
        emit({ type: "message_start", message: { role: "assistant" } });
      }
      if (chunk) {
        assistantText += chunk;
        emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: assistantText }] } });
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      if (kind === "tool_call") closeAssistantMessage("toolUse");
      emit({ type: "message_update", message: { role: "assistant", content: [] }, tool: update });
      return;
    }
    if (kind === "agent_thought_chunk") return;
  }

  function settleTurn(stopReason = "end_turn") {
    const reason = stopReason === "cancelled" || stopReason === "cancel" ? "aborted" : stopReason === "end_turn" ? "stop" : stopReason;
    if (assistantText) {
      emit({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: assistantText }], stopReason: reason },
      });
    }
    if (turnOpen) emit({ type: "turn_end" });
    turnOpen = false;
    promptBusy = false;
    emit({ type: "agent_settled", stopReason: reason });
    assistantText = "";
  }

  function handleLine(line) {
    const text = line.replace(/\r$/, "");
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (error) {
      log("warn", "acp-frame", String(error?.message ?? error));
      return;
    }
    handleMessage(msg);
  }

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
  child.stderr?.setEncoding?.("utf8");
  child.stderr?.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-STDERR_CAP);
  });
  child.stdin?.on?.("error", (error) => log("warn", "acp-stdin", String(error?.message ?? error)));
  child.on("error", (error) => log("warn", "acp-spawn", String(error?.message ?? error)));
  child.on("exit", (code, signal) => {
    exited = { code, signal };
    for (const [, waiting] of pending) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error(`acp-exit ${code ?? signal ?? ""}`.trim()));
    }
    pending.clear();
    for (const listener of [...exitListeners]) listener(exited);
  });

  ready = (async () => {
    await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    });
    const auth = await request("authenticate", { methodId: "cached_token", _meta: { headless: true } }).catch((error) => {
      log("warn", "acp-auth", String(error?.message ?? error));
      return null;
    });
    if (auth?.error) throw new Error(String(auth.error.message ?? auth.error));
    const workdir = cwd ?? process.cwd();
    if (resumeSessionId) {
      const loaded = await request("session/load", {
        cwd: workdir,
        sessionId: resumeSessionId,
        mcpServers: [],
      }).catch((error) => {
        log("warn", "acp-load", String(error?.message ?? error));
        return null;
      });
      sessionId = loaded?.sessionId ?? loaded?.session?.sessionId ?? resumeSessionId;
      if (loaded && !loaded.error) return sessionId;
      log("warn", "acp-load-fallback-new", resumeSessionId);
    }
    const created = await request("session/new", { cwd: workdir, mcpServers: [], _meta: { yoloMode: true } });
    sessionId = created?.sessionId ?? created?.session?.sessionId ?? null;
    if (!sessionId) throw new Error("acp session/new returned no sessionId");
    return sessionId;
  })();

  return {
    mode: "acp",
    kind: "grok",
    pid: child.pid ?? null,
    session,
    exited: () => exited,
    kill: (signal) => child.kill(signal),
    stderrTail: (limit = 1024) => stderr.slice(-limit),
    write,
    command: async (type) => {
      // Core may ask switch_session / new_session after handshake; ACP sessions are process-owned.
      if (type === "switch_session" || type === "new_session") return { sessionId };
      throw new Error(`acp command unsupported: ${type}`);
    },
    onEvent: (listener) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    state: async () => {
      await ready;
      return { sessionId, isStreaming: promptBusy, messageCount: 0 };
    },
    prompt: async ({ text }) => {
      await ready;
      assistantText = "";
      turnOpen = false;
      promptBusy = true;
      emit({ type: "turn_start" });
      const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: String(text ?? "") }] }, 0);
      const stopReason = result?.stopReason ?? result?.stop_reason ?? "end_turn";
      settleTurn(stopReason);
      return "started";
    },
    steer: async ({ text }) => {
      await ready;
      if (!promptBusy) {
        await request("session/prompt", { sessionId, prompt: [{ type: "text", text: String(text ?? "") }] }, 0);
        return "started";
      }
      steerDegraded += 1;
      log("warn", "steer-degraded", session, `count=${steerDegraded}`);
      // Mid-turn prompt queues on Grok; fire-and-forget and tell core it was accepted as queue.
      request("session/prompt", { sessionId, prompt: [{ type: "text", text: String(text ?? "") }] }, 0).catch((error) =>
        log("warn", "steer-queue", String(error?.message ?? error)),
      );
      return "queued";
    },
    abort: async () => {
      notify("session/cancel", { sessionId });
      settleTurn("cancelled");
      return { ok: true };
    },
    close: async () => {
      if (exited) return;
      try {
        notify("session/cancel", { sessionId });
      } catch {}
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
    },
  };
}
