import { spawn as spawnProcess } from "node:child_process";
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
import { INTERACTION_REQUEST } from "../../application/contracts/workers.ts";

export const HANDSHAKE_MS = 30_000;
export const STDERR_CAP = 8 * 1024;
const ABORT_SETTLE_MS = 10_000;

/**
 * ACP content blocks carry images as `{ type: "image", data, mimeType }` — exactly the
 * shape expandAttachments produces (the source path is the carrier for other workers,
 * not part of the wire block).
 */
export function contentOf(text: unknown, images?: any[]): any[] {
  const content: any[] = [{ type: "text", text: String(text ?? "") }];
  for (const image of images ?? []) {
    content.push({ type: "image", data: image.data, mimeType: image.mimeType });
  }
  return content;
}

/**
 * Shared ACP worker: newline JSON-RPC over stdio, Pi-shaped events for core.
 * Cancel = notification `session/cancel` (no id). Mid-turn steer is degraded (queued).
 *
 * Harness-specific bits (spawn argv, initialize/auth/session/new) stay in the caller via
 * `defaultArgs` + `handshake`.
 *
 * @param {object} opts
 * @param {string} opts.kind worker kind label (`grok` / `opencode` / …)
 * @param {string[]} opts.defaultArgs argv when `args` is omitted
 * @param {(api: {
 *   request: (method: string, params?: object, timeoutMs?: number) => Promise<any>,
 *   notify: (method: string, params?: object) => boolean,
 *   log: Function,
 *   cwd: string,
 *   resumeSessionId: string | null,
 *   setSessionId: (id: string | null) => void,
 * }) => Promise<string>} opts.handshake resolves to the live sessionId
 * @param {string[]} [opts.promptCompleteMethods] extra/alias methods that settle a turn
 */
type AcpHandshakeApi = {
  request: (method: string, params?: Record<string, any>, timeoutMs?: number) => Promise<any>;
  notify: (method: string, params?: Record<string, any>) => boolean;
  log: (...args: any[]) => void;
  cwd: string;
  resumeSessionId: string | null;
  setSessionId: (id: string | null) => void;
  setSteering?: (value: any) => void;
};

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
}: {
  kind: string;
  bin: string;
  session?: any;
  cwd?: string;
  env?: Record<string, string>;
  log?: (...args: any[]) => void;
  deps?: { spawn?: typeof spawnProcess } & Record<string, any>;
  handshakeMs?: number;
  args?: string[] | null;
  defaultArgs: string[];
  resumeSessionId?: string | null;
  handshake: (api: AcpHandshakeApi) => Promise<string>;
  promptCompleteMethods?: string[];
}) {
  if (!kind) throw new Error("acp worker requires kind");
  if (typeof handshake !== "function") throw new Error("acp worker requires handshake");
  const spawn = deps.spawn ?? spawnProcess;
  const child = spawn(bin, args ?? defaultArgs, {
    cwd,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  const pending = new Map<number, { resolve: (value: any) => void; reject: (reason: any) => void; timer: ReturnType<typeof setTimeout> | null; method: string }>();
  const eventListeners = new Set<(record: any) => void>();
  const exitListeners = new Set<(exited: any) => void>();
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
  let activePrompt: Promise<any> | null = null;
  let steering = false;
  let steerDegraded = 0;

  function write(record: any): boolean {
    if (exited || !child.stdin?.writable) return false;
    child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  function emit(record: any): void {
    for (const listener of eventListeners) {
      try {
        listener(record);
      } catch (error) {
        log("warn", "acp-listener", String(error instanceof Error ? error.message : error));
      }
    }
  }

  /**
   * @param {number | null | undefined} timeoutMs handshake default; `0` / `Infinity` / `null` = no wall clock
   *   (conversation rounds already have stall + the conversation budget — same contract as pre-multi-bot pi RPC).
   */
  function request(method: string, params: Record<string, any> = {}, timeoutMs: number = handshakeMs): Promise<any> {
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

  function notify(method: string, params: Record<string, any> = {}): boolean {
    return write({ jsonrpc: "2.0", method, params });
  }

  function handleMessage(msg: any): void {
    if (!msg || typeof msg !== "object") return;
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
      handleUpdate(msg.params?.update ?? msg.params);
      return;
    }
    if (msg.method && completeMethods.has(msg.method)) {
      settleTurn(msg.params?.stopReason ?? "end_turn");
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
   * Answer every server→client request. An unanswered request is a round that never
   * ends: that is how job-7010 sat silent for ten minutes on a question nobody could see.
   * - permission: choose an allow option from the harness's own list, never a hardcoded id.
   * - ask: nothing in an IM thread can operate the dialog; close it and tell the model so.
   * - anything else: refuse loudly, so the harness degrades instead of waiting on us.
   */
  function handleServerRequest(msg: any): void {
    if (msg.method === "session/request_permission") {
      const choice = choosePermissionOption(msg.params?.options);
      const selectedOptionId = choice?.optionId ?? null;
      emit({
        type: "acp_wire",
        promptBusy,
        ...summarizeAcpWire(msg, {
          completeMethods,
          selectedOptionId,
          selectedOptionKind: choice?.kind ?? null,
        }),
      });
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
      emit({
        type: INTERACTION_REQUEST,
        kind: "question",
        requestId: String(msg.id),
        method: String(msg.method),
        toolCallId: msg.params?.toolCallId ?? null,
        questionCount: Array.isArray(msg.params?.questions) ? msg.params.questions.length : null,
        declinedWith: ASK_DECLINE_OUTCOME,
      });
      write({ jsonrpc: "2.0", id: msg.id, result: { outcome: ASK_DECLINE_OUTCOME } });
      return;
    }
    write({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `method not found: ${msg.method}` },
    });
  }

  /**
   * One assistant message = the text streamed before the next tool call, or before the turn ends.
   * Closing it on the tool-call boundary reproduces Pi's `stopReason: toolUse`, which core drops:
   * only the closing message of a turn reaches Slack.
   */
  function closeAssistantMessage(reason: string): void {
    if (!assistantText) return;
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: assistantText }], stopReason: reason } });
    assistantText = "";
    emit({ type: "message_start", message: { role: "assistant" } });
  }

  function handleUpdate(update: any): void {
    if (!update) return;
    const updateKind = sessionUpdateKind(update);
    if (!isContentUpdate(updateKind)) return;
    if (isTextOpenUpdate(updateKind)) {
      const chunk = update.content?.text ?? update.text ?? update.content?.[0]?.text ?? "";
      if (!turnOpen) {
        turnOpen = true;
        emit({ type: "turn_start" });
        emit({ type: "message_start", message: { role: "assistant" } });
      }
      if (chunk) {
        assistantText += chunk;
        turnHadText = true;
        emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: assistantText }] } });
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
    emit({ type: "agent_settled", stopReason: reason, aborted: reason === "aborted" });
    assistantText = "";
    turnHadText = false;
  }

  function handleLine(line: string): void {
    const text = line.replace(/\r$/, "");
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (error) {
      log("warn", "acp-frame", String(error instanceof Error ? error.message : error));
      return;
    }
    handleMessage(msg);
  }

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
  child.stderr?.setEncoding?.("utf8");
  child.stderr?.on("data", (chunk: any) => {
    stderr = `${stderr}${chunk}`.slice(-STDERR_CAP);
  });
  child.stdin?.on?.("error", (error: any) => log("warn", "acp-stdin", String(error instanceof Error ? error.message : error)));
  child.on("error", (error: any) => log("warn", "acp-spawn", String(error instanceof Error ? error.message : error)));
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
    /** `native` when the harness advertises `_meta.steering`; `none` means ACP refuses a second prompt. */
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
    onEvent: (listener: (record: any) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onExit: (listener: (exited: any) => void) => {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    state: async () => {
      await ready;
      return { sessionId, isStreaming: promptBusy, messageCount: 0 };
    },
    prompt: async ({ text, images }: { text: string; images?: any[] }) => {
      await ready;
      assistantText = "";
      turnOpen = false;
      promptBusy = true;
      // Waiting for first content frame; turn_start fires when turnOpen flips in handleUpdate.
      emit({ type: "turn_waiting" });
      activePrompt = request("session/prompt", { sessionId, prompt: contentOf(text, images) }, 0);
      let result;
      try {
        result = await activePrompt;
      } finally {
        activePrompt = null;
      }
      const stopReason = result?.stopReason ?? result?.stop_reason ?? "end_turn";
      settleTurn(stopReason);
      return "started";
    },
    steer: async ({ text, images }: { text: string; images?: any[] }) => {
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

/** Load-or-new session helper shared by grok / opencode handshakes. */
export async function acpLoadOrNewSession({ request, log, cwd, resumeSessionId, setSessionId, sessionNewParams }: { request: (method: string, params?: Record<string, any>, timeoutMs?: number) => Promise<any>; log: (...args: any[]) => void; cwd: string; resumeSessionId: string | null; setSessionId: (id: any) => void; sessionNewParams: (cwd: string) => any }) {
  if (resumeSessionId) {
    const loaded = await request("session/load", {
      cwd,
      sessionId: resumeSessionId,
      mcpServers: [],
    }).catch((error) => {
      log("warn", "acp-load", String(error instanceof Error ? error.message : error));
      return null;
    });
    const id = loaded?.sessionId ?? loaded?.session?.sessionId ?? resumeSessionId;
    setSessionId(id);
    if (loaded && !loaded.error) return id;
    log("warn", "acp-load-fallback-new", resumeSessionId);
  }
  const created = await request("session/new", sessionNewParams(cwd));
  const id = created?.sessionId ?? created?.session?.sessionId ?? null;
  setSessionId(id);
  if (!id) throw new Error("acp session/new returned no sessionId");
  return id;
}
