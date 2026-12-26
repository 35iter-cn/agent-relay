import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  isContentUpdate,
  isTextOpenUpdate,
  sessionUpdateKind,
  shouldJournalAcpWire,
  summarizeAcpWire,
  turnCompletedFromWire,
  turnResultFromWire,
} from "./acp-frames.ts";

export { ABORT_SETTLE_MS, HANDSHAKE_MS, STDERR_CAP, contentOf } from "./acp-contract.ts";
import { ABORT_SETTLE_MS, HANDSHAKE_MS, STDERR_CAP, contentOf } from "./acp-contract.ts";
import type { AcpWorkerOptions } from "./acp-contract.ts";
import { createServerRequestHandler } from "./acp-server-request.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type {
  WorkerExit,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerRecord } from "./types.ts";

export function createAcpWorker({
  kind,
  bin,
  session,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  handshakeMs = HANDSHAKE_MS,
  args = null,
  defaultArgs,
  resumeSessionId = null,
  handshake,
  promptCompleteMethods = ["session/prompt_complete"],
}: AcpWorkerOptions) {
  if (!kind) throw new Error("acp worker requires kind");
  if (typeof handshake !== "function") throw new Error("acp worker requires handshake");
  const spawn = deps.spawn ?? spawnProcess;
  const child = spawn(bin, args ?? defaultArgs, {
    cwd,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  }) as ChildProcessWithoutNullStreams;

  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown> | null) => void;
      reject: (reason: unknown) => void;
      timer: ReturnType<typeof setTimeout> | null;
      method: string;
    }
  >();
  const eventListeners = new Set<(record: WorkerRecord) => void>();
  const exitListeners = new Set<(exited: WorkerExit) => void>();
  const completeMethods = new Set(promptCompleteMethods);
  let buffer = "";
  let stderr = "";
  let seq = 0;
  let exited: { code: number | null; signal: string | null } | null = null;
  let sessionId: string | null = null;
  let ready: Promise<string> | null = null;
  let assistantText = "";
  let turnOpen = false;
  let turnHadText = false;
  let promptBusy = false;
  let activePrompt: Promise<Record<string, unknown> | null> | null = null;
  let promptGeneration = 0;
  let steering = false;
  let steerDegraded = 0;

  function write(record: Record<string, unknown>): boolean {
    if (exited || !child.stdin?.writable) return false;
    child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  function emit(record: WorkerRecord): void {
    for (const listener of eventListeners) {
      try {
        listener(record);
      } catch (error) {
        log("warn", "acp-listener", errorMessage(error));
      }
    }
  }

  function request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = handshakeMs,
  ): Promise<Record<string, unknown> | null> {
    if (exited)
      return Promise.reject(new Error(`acp-exit ${exited.code ?? exited.signal ?? ""}`.trim()));
    const id = (seq += 1);
    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
    return new Promise<Record<string, unknown> | null>((resolve, reject) => {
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

  function notify(method: string, params: Record<string, unknown> = {}): boolean {
    return write({ jsonrpc: "2.0", method, params });
  }

  function handleMessage(rawMsg: unknown): void {
    if (!rawMsg || typeof rawMsg !== "object") return;
    const msg = rawMsg as Record<string, unknown>;
    // Server-initiated path: journal vendor/terminal frames only (not every chunk).
    if (!activePrompt && shouldJournalAcpWire(msg) && msg.method !== "session/request_permission") {
      emit({ type: "acp_wire", promptBusy: false, ...summarizeAcpWire(msg, { completeMethods }) });
    }
    // A message carrying `method` is a request or a notification, never one of our
    // responses. It has to be branched on before the pending table: grok's asks arrive
    // with ids 0/1 while our own requests start at 1, so an id alone cannot tell the
    // two directions apart — matching on it resolves the wrong promise.
    if (msg.method && msg.id != null) {
      handleServerRequest(msg);
      return;
    }
    // Auto-wake has no session/prompt; Grok emits turn_completed on _x.ai/session_notification.
    // Only settle when we are not already awaiting a client prompt (avoid double-settle).
    const turnDone = turnCompletedFromWire(msg);
    if (turnDone && !activePrompt) {
      settleTurn(turnDone.stopReason);
      return;
    }
    // Claude ACP auto-wake ends a round with a cost-bearing usage_update, no prompt result.
    // Settle only when we are not awaiting our own prompt and the turn has produced text.
    const turnResult = turnResultFromWire(msg);
    if (turnResult && !activePrompt && turnHadText) {
      settleTurn("end_turn");
      return;
    }
    if (msg.method === "session/update") {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<
        string,
        unknown
      >;
      handleUpdate(params.update ?? params);
      return;
    }
    if (typeof msg.method === "string" && completeMethods.has(msg.method)) {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<
        string,
        unknown
      >;
      settleTurn(String(params.stopReason ?? "end_turn"));
      return;
    }
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const waiting = pending.get(msg.id);
      if (!waiting) return;
      pending.delete(msg.id);
      if (waiting.timer) clearTimeout(waiting.timer);
      if (msg.error) {
        const err = msg.error as Record<string, unknown>;
        waiting.reject(new Error(String(err.message ?? msg.error)));
      } else {
        waiting.resolve(
          msg.result && typeof msg.result === "object"
            ? (msg.result as Record<string, unknown>)
            : null,
        );
      }
    }
  }

  const handleServerRequest = createServerRequestHandler({
    emit,
    write,
    completeMethods,
    getPromptBusy: () => promptBusy,
  });

  function closeAssistantMessage(reason: string): void {
    if (!assistantText) return;
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: assistantText }],
        stopReason: reason,
      },
    });
    assistantText = "";
    emit({ type: "message_start", message: { role: "assistant" } });
  }

  function handleUpdate(rawUpdate: unknown): void {
    if (!rawUpdate || typeof rawUpdate !== "object") return;
    const update = rawUpdate as Record<string, unknown>;
    const updateKind = sessionUpdateKind(update);
    if (!isContentUpdate(updateKind)) return;
    if (isTextOpenUpdate(updateKind)) {
      const content =
        update.content && typeof update.content === "object"
          ? (update.content as Record<string, unknown>)
          : {};
      const contentList = Array.isArray(update.content) ? update.content : [];
      const first =
        contentList[0] && typeof contentList[0] === "object"
          ? (contentList[0] as Record<string, unknown>)
          : {};
      const chunk = String(content.text ?? update.text ?? first.text ?? "");
      if (!turnOpen) {
        turnOpen = true;
        emit({ type: "turn_start" });
        emit({ type: "message_start", message: { role: "assistant" } });
      }
      if (chunk) {
        assistantText += chunk;
        turnHadText = true;
        emit({
          type: "message_update",
          message: { role: "assistant", content: [{ type: "text", text: assistantText }] },
        });
      }
      return;
    }
    if (updateKind === "tool_call" || updateKind === "tool_call_update") {
      if (updateKind === "tool_call") closeAssistantMessage("toolUse");
      if (!turnOpen) {
        turnOpen = true;
        emit({ type: "turn_start" });
      }
      emit({ type: "message_update", message: { role: "assistant", content: [] }, tool: update });
      return;
    }
    if (updateKind === "agent_thought_chunk" || updateKind === "plan") {
      if (!turnOpen) {
        turnOpen = true;
        emit({ type: "turn_start" });
      }
    }
  }

  function settleTurn(stopReason: string = "end_turn"): void {
    const reason =
      stopReason === "cancelled" || stopReason === "cancel"
        ? "aborted"
        : stopReason === "end_turn"
          ? "stop"
          : stopReason;
    if (assistantText) {
      emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: assistantText }],
          stopReason: reason,
        },
      });
    }
    if (turnOpen) emit({ type: "turn_end" });
    turnOpen = false;
    promptBusy = false;
    emit({ type: "agent_settled", stopReason: reason, aborted: reason === "aborted" });
    assistantText = "";
    turnHadText = false;
  }

  function handleLine(line: string): void {
    const text = line.replace(/\r$/, "");
    if (!text) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch (error) {
      log("warn", "acp-frame", errorMessage(error));
      return;
    }
    handleMessage(msg);
  }

  child.stdout?.setEncoding?.("utf8");
  child.stdout?.on("data", (rawChunk: unknown) => {
    buffer += String(rawChunk);
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      handleLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  });
  child.stderr?.setEncoding?.("utf8");
  child.stderr?.on("data", (rawChunk: unknown) => {
    stderr = `${stderr}${String(rawChunk)}`.slice(-STDERR_CAP);
  });
  child.stdin?.on?.("error", (error: unknown) =>
    log("warn", "acp-stdin", String(error instanceof Error ? error.message : error)),
  );
  child.on("error", (error: unknown) =>
    log("warn", "acp-spawn", String(error instanceof Error ? error.message : error)),
  );
  child.on("exit", (code: number | null, signal: string | null) => {
    exited = { code, signal };
    for (const [, waiting] of pending) {
      if (waiting.timer) clearTimeout(waiting.timer);
      waiting.reject(new Error(`acp-exit ${code ?? signal ?? ""}`.trim()));
    }
    pending.clear();
    for (const listener of [...exitListeners]) listener(exited);
  });

  ready = (async () => {
    const id = await handshake({
      request,
      notify,
      log,
      cwd: cwd ?? process.cwd(),
      resumeSessionId,
      setSessionId: (id) => {
        sessionId = id;
      },
      setSteering: (value) => {
        steering = Boolean(value);
      },
    });
    sessionId = id ?? sessionId;
    if (!sessionId) throw new Error("acp handshake returned no sessionId");
    return sessionId;
  })();

  return {
    mode: "acp",

    get steerMode() {
      return steering ? "native" : "none";
    },
    kind,
    pid: child.pid ?? null,
    session,
    exited: () => exited,
    kill: (signal: string) => child.kill(signal as NodeJS.Signals),
    stderrTail: (limit: number = 1024) => stderr.slice(-limit),
    write,
    command: async (type: string) => {
      // Core may ask switch_session / new_session after handshake; ACP sessions are process-owned.
      if (type === "switch_session" || type === "new_session") return { sessionId };
      throw new Error(`acp command unsupported: ${type}`);
    },
    onEvent: (listener: (record: WorkerRecord) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onExit: (listener: (exited: WorkerExit) => void) => {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    state: async (): Promise<WorkerStateSnapshot> => {
      await ready;
      return { sessionId, isStreaming: promptBusy, messageCount: 0 };
    },
    prompt: async ({ text, images }: WorkerPromptInput): Promise<string> => {
      await ready;
      assistantText = "";
      turnOpen = false;
      promptBusy = true;
      promptGeneration += 1;
      const generation = promptGeneration;
      // Waiting for first content frame; turn_start fires when turnOpen flips in handleUpdate.
      emit({ type: "turn_waiting" });
      const inflight = request("session/prompt", { sessionId, prompt: contentOf(text, images) }, 0);
      activePrompt = inflight;
      let result;
      try {
        result = await inflight;
      } finally {
        if (activePrompt === inflight) activePrompt = null;
      }
      if (generation !== promptGeneration || !promptBusy) {
        log("info", "stale-rpc-dropped", `${sessionId} ${generation}`);
        return "started";
      }
      const stopReason = String(result?.stopReason ?? result?.stop_reason ?? "end_turn");
      settleTurn(stopReason);
      return "started";
    },
    steer: async ({ text, images }: WorkerPromptInput): Promise<string | null> => {
      await ready;
      if (!promptBusy) {
        await request("session/prompt", { sessionId, prompt: contentOf(text, images) }, 0);
        return "started";
      }
      const prompt = contentOf(text, images);
      if (steering) {
        // Non-standard extension opencode advertises in `_meta.steering`: the text
        // joins the running turn at the next step boundary. No cancel, no loss.
        const result = await request("_session/steering", { sessionId, prompt }, 30_000);
        return result?.outcome === "injected" ? "steered" : null;
      }
      // ACP v1 allows one active prompt per session: a second `session/prompt` is
      // refused, not queued. Do not send it and do not claim it landed — returning
      // null hands the message back to core, which either cancels this turn
      // (`steerMode: none`) or queues the message behind it.
      steerDegraded += 1;
      log("warn", "steer-degraded", session, `count=${steerDegraded}`);
      return null;
    },
    abort: async () => {
      const inflight = activePrompt;
      notify("session/cancel", { sessionId });
      if (!inflight) {
        settleTurn("cancelled");
        return { ok: true };
      }
      // ACP answers the cancelled prompt with `cancelled`; wait for it before the
      // next prompt goes out, or it is refused as "already has an active prompt".
      const timedOut = await Promise.race([
        inflight.then(() => false).catch(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(true), ABORT_SETTLE_MS)),
      ]);
      if (timedOut) settleTurn("cancelled");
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
      await new Promise<void>((resolve) => {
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

export { acpLoadOrNewSession } from "./acp-handshake.ts";
