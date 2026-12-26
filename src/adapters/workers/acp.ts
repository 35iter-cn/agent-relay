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
import type { Log } from "../../application/contracts/config.ts";
import type {
  TimerHandle,
  WorkerExit,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener, WorkerRecord } from "./types.ts";

interface AcpPendingRequest {
  resolve: (value: Record<string, unknown> | null) => void;
  reject: (reason: unknown) => void;
  timer: TimerHandle | null;
  method: string;
}

export class AcpWorker implements WorkerHandle {
  [key: string]: unknown;
  readonly mode = "acp";
  readonly kind: string;
  readonly pid: number | null;
  readonly session: unknown;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly log: Log;
  private readonly handshakeMs: number;
  private readonly handshake: AcpWorkerOptions["handshake"];
  private readonly cwd: string | undefined;
  private readonly resumeSessionId: string | null;
  private readonly pending = new Map<number, AcpPendingRequest>();
  private readonly eventListeners = new Set<WorkerListener>();
  private readonly exitListeners = new Set<(exited: WorkerExit) => void>();
  private readonly completeMethods: Set<string>;
  private readonly handleServerRequest: (rawMsg: unknown) => void;
  private buffer = "";
  private stderr = "";
  private seq = 0;
  private exitRecord: WorkerExit | null = null;
  private sessionId: string | null = null;
  private readonly ready: Promise<string>;
  private assistantText = "";
  private turnOpen = false;
  private turnHadText = false;
  private promptBusy = false;
  private activePrompt: Promise<Record<string, unknown> | null> | null = null;
  private promptGeneration = 0;
  private steering = false;
  private steerDegraded = 0;

  constructor({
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
    this.kind = kind;
    this.log = log;
    this.handshakeMs = handshakeMs;
    this.handshake = handshake;
    this.cwd = cwd;
    this.resumeSessionId = resumeSessionId;
    this.session = session;
    this.completeMethods = new Set(promptCompleteMethods);
    const spawn = deps.spawn ?? spawnProcess;
    this.child = spawn(bin, args ?? defaultArgs, {
      cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    }) as ChildProcessWithoutNullStreams;
    this.pid = this.child.pid ?? null;
    this.handleServerRequest = createServerRequestHandler({
      emit: (record) => this.emit(record),
      write: (record) => this.write(record),
      completeMethods: this.completeMethods,
      getPromptBusy: () => this.promptBusy,
    });
    this.attachProcess();
    this.ready = this.initialize();
  }

  private async initialize(): Promise<string> {
    const id = await this.handshake({
      request: this.request.bind(this),
      notify: this.notify.bind(this),
      log: this.log,
      cwd: this.cwd ?? process.cwd(),
      resumeSessionId: this.resumeSessionId,
      setSessionId: (id) => {
        this.sessionId = id;
      },
      setSteering: (value) => {
        this.steering = Boolean(value);
      },
    });
    this.sessionId = id ?? this.sessionId;
    if (!this.sessionId) throw new Error("acp handshake returned no sessionId");
    return this.sessionId;
  }

  private attachProcess(): void {
    this.child.stdout?.setEncoding?.("utf8");
    this.child.stdout?.on("data", (rawChunk: unknown) => {
      this.buffer += String(rawChunk);
      let index = this.buffer.indexOf("\n");
      while (index >= 0) {
        this.handleLine(this.buffer.slice(0, index));
        this.buffer = this.buffer.slice(index + 1);
        index = this.buffer.indexOf("\n");
      }
    });
    this.child.stderr?.setEncoding?.("utf8");
    this.child.stderr?.on("data", (rawChunk: unknown) => {
      this.stderr = `${this.stderr}${String(rawChunk)}`.slice(-STDERR_CAP);
    });
    this.child.stdin?.on?.("error", (error: unknown) =>
      this.log("warn", "acp-stdin", String(error instanceof Error ? error.message : error)),
    );
    this.child.on("error", (error: unknown) =>
      this.log("warn", "acp-spawn", String(error instanceof Error ? error.message : error)),
    );
    this.child.on("exit", (code: number | null, signal: string | null) => {
      const exited: WorkerExit = { code, signal };
      this.exitRecord = exited;
      for (const [, waiting] of this.pending) {
        clearTimeout(waiting.timer ?? undefined);
        waiting.reject(new Error(`acp-exit ${code ?? signal ?? ""}`.trim()));
      }
      this.pending.clear();
      for (const listener of [...this.exitListeners]) listener(exited);
    });
  }

  write(record: Record<string, unknown>): boolean {
    if (this.exitRecord || !this.child.stdin?.writable) return false;
    this.child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  private emit(record: WorkerRecord): void {
    for (const listener of this.eventListeners) {
      try {
        listener(record);
      } catch (error) {
        this.log("warn", "acp-listener", errorMessage(error));
      }
    }
  }

  private request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<Record<string, unknown> | null> {
    if (this.exitRecord)
      return Promise.reject(
        new Error(`acp-exit ${this.exitRecord.code ?? this.exitRecord.signal ?? ""}`.trim()),
      );
    const id = (this.seq += 1);
    const timeout = timeoutMs === undefined ? this.handshakeMs : timeoutMs;
    const bounded = Number.isFinite(timeout) && timeout > 0;
    const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown> | null>();
    const timer = bounded
      ? setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`acp-timeout ${method}`));
        }, timeout)
      : null;
    this.pending.set(id, { resolve, reject, timer, method });
    try {
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        clearTimeout(timer ?? undefined);
        this.pending.delete(id);
        reject(new Error("acp-stdin-closed"));
      }
    } catch (error) {
      reject(error);
    }
    return promise;
  }

  private notify(method: string, params: Record<string, unknown> = {}): boolean {
    return this.write({ jsonrpc: "2.0", method, params });
  }

  private handleMessage(rawMsg: unknown): void {
    if (!rawMsg || typeof rawMsg !== "object") return;
    const msg = rawMsg as Record<string, unknown>;
    // Server-initiated path: journal vendor/terminal frames only (not every chunk).
    if (
      !this.activePrompt &&
      shouldJournalAcpWire(msg) &&
      msg.method !== "session/request_permission"
    ) {
      this.emit({
        type: "acp_wire",
        promptBusy: false,
        ...summarizeAcpWire(msg, { completeMethods: this.completeMethods }),
      });
    }
    // A message carrying `method` is a request or a notification, never one of our
    // responses. It has to be branched on before the pending table: grok's asks arrive
    // with ids 0/1 while our own requests start at 1, so an id alone cannot tell the
    // two directions apart — matching on it resolves the wrong promise.
    if (msg.method && msg.id != null) {
      this.handleServerRequest(msg);
      return;
    }
    // Auto-wake has no session/prompt; Grok emits turn_completed on _x.ai/session_notification.
    // Only settle when we are not already awaiting a client prompt (avoid double-settle).
    const turnDone = turnCompletedFromWire(msg);
    if (turnDone && !this.activePrompt) {
      this.settleTurn(turnDone.stopReason);
      return;
    }
    // Claude ACP auto-wake ends a round with a cost-bearing usage_update, no prompt result.
    // Settle only when we are not awaiting our own prompt and the turn has produced text.
    const turnResult = turnResultFromWire(msg);
    if (turnResult && !this.activePrompt && this.turnHadText) {
      this.settleTurn("end_turn");
      return;
    }
    if (msg.method === "session/update") {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<
        string,
        unknown
      >;
      this.handleUpdate(params.update ?? params);
      return;
    }
    if (typeof msg.method === "string" && this.completeMethods.has(msg.method)) {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<
        string,
        unknown
      >;
      this.settleTurn(String(params.stopReason ?? "end_turn"));
      return;
    }
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const waiting = this.pending.get(msg.id);
      if (!waiting) return;
      this.pending.delete(msg.id);
      clearTimeout(waiting.timer ?? undefined);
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

  private closeAssistantMessage(reason: string): void {
    if (!this.assistantText) return;
    this.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: this.assistantText }],
        stopReason: reason,
      },
    });
    this.assistantText = "";
    this.emit({ type: "message_start", message: { role: "assistant" } });
  }

  private handleUpdate(rawUpdate: unknown): void {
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
      if (!this.turnOpen) {
        this.turnOpen = true;
        this.emit({ type: "turn_start" });
        this.emit({ type: "message_start", message: { role: "assistant" } });
      }
      if (chunk) {
        this.assistantText += chunk;
        this.turnHadText = true;
        this.emit({
          type: "message_update",
          message: { role: "assistant", content: [{ type: "text", text: this.assistantText }] },
        });
      }
      return;
    }
    if (updateKind === "tool_call" || updateKind === "tool_call_update") {
      if (updateKind === "tool_call") this.closeAssistantMessage("toolUse");
      if (!this.turnOpen) {
        this.turnOpen = true;
        this.emit({ type: "turn_start" });
      }
      this.emit({
        type: "message_update",
        message: { role: "assistant", content: [] },
        tool: update,
      });
      return;
    }
    if (updateKind === "agent_thought_chunk" || updateKind === "plan") {
      if (!this.turnOpen) {
        this.turnOpen = true;
        this.emit({ type: "turn_start" });
      }
    }
  }

  private settleTurn(stopReason: string = "end_turn"): void {
    const reason =
      stopReason === "cancelled" || stopReason === "cancel"
        ? "aborted"
        : stopReason === "end_turn"
          ? "stop"
          : stopReason;
    if (this.assistantText) {
      this.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: this.assistantText }],
          stopReason: reason,
        },
      });
    }
    if (this.turnOpen) this.emit({ type: "turn_end" });
    this.turnOpen = false;
    this.promptBusy = false;
    this.emit({ type: "agent_settled", stopReason: reason, aborted: reason === "aborted" });
    this.assistantText = "";
    this.turnHadText = false;
  }

  private handleLine(line: string): void {
    const text = line.replace(/\r$/, "");
    if (!text) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch (error) {
      this.log("warn", "acp-frame", errorMessage(error));
      return;
    }
    this.handleMessage(msg);
  }

  get steerMode(): string {
    return this.steering ? "native" : "none";
  }

  exited(): WorkerExit | null {
    return this.exitRecord;
  }

  kill(signal: string): unknown {
    return this.child.kill(signal as NodeJS.Signals);
  }

  stderrTail(limit: number = 1024): string {
    return this.stderr.slice(-limit);
  }

  async command(type: string): Promise<unknown> {
    // Core may ask switch_session / new_session after handshake; ACP sessions are process-owned.
    if (type === "switch_session" || type === "new_session") return { sessionId: this.sessionId };
    throw new Error(`acp command unsupported: ${type}`);
  }

  onEvent(listener: WorkerListener): () => boolean {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  async state(): Promise<WorkerStateSnapshot> {
    await this.ready;
    return { sessionId: this.sessionId, isStreaming: this.promptBusy, messageCount: 0 };
  }

  async prompt({ text, images }: WorkerPromptInput): Promise<string> {
    await this.ready;
    this.assistantText = "";
    this.turnOpen = false;
    this.promptBusy = true;
    this.promptGeneration += 1;
    const generation = this.promptGeneration;
    // Waiting for first content frame; turn_start fires when turnOpen flips in handleUpdate.
    this.emit({ type: "turn_waiting" });
    const inflight = this.request(
      "session/prompt",
      { sessionId: this.sessionId, prompt: contentOf(text, images) },
      0,
    );
    this.activePrompt = inflight;
    let result: Record<string, unknown> | null = null;
    try {
      result = await inflight;
    } finally {
      if (this.activePrompt === inflight) this.activePrompt = null;
    }
    if (generation !== this.promptGeneration || !this.promptBusy) {
      this.log("info", "stale-rpc-dropped", `${this.sessionId} ${generation}`);
      return "started";
    }
    const stopReason = String(result?.stopReason ?? result?.stop_reason ?? "end_turn");
    this.settleTurn(stopReason);
    return "started";
  }

  async steer({ text, images }: WorkerPromptInput): Promise<string | null> {
    await this.ready;
    if (!this.promptBusy) {
      await this.request(
        "session/prompt",
        { sessionId: this.sessionId, prompt: contentOf(text, images) },
        0,
      );
      return "started";
    }
    const prompt = contentOf(text, images);
    if (this.steering) {
      // Non-standard extension opencode advertises in `_meta.steering`: the text
      // joins the running turn at the next step boundary. No cancel, no loss.
      const result = await this.request(
        "_session/steering",
        { sessionId: this.sessionId, prompt },
        30_000,
      );
      return result?.outcome === "injected" ? "steered" : null;
    }
    // ACP v1 allows one active prompt per session: a second `session/prompt` is
    // refused, not queued. Do not send it and do not claim it landed — returning
    // null hands the message back to core, which either cancels this turn
    // (`steerMode: none`) or queues the message behind it.
    this.steerDegraded += 1;
    this.log("warn", "steer-degraded", this.session, `count=${this.steerDegraded}`);
    return null;
  }

  async abort(): Promise<{ ok: boolean }> {
    const inflight = this.activePrompt;
    this.notify("session/cancel", { sessionId: this.sessionId });
    if (!inflight) {
      this.settleTurn("cancelled");
      return { ok: true };
    }
    // ACP answers the cancelled prompt with `cancelled`; wait for it before the
    // next prompt goes out, or it is refused as "already has an active prompt".
    const timeout = Promise.withResolvers<boolean>();
    setTimeout(() => timeout.resolve(true), ABORT_SETTLE_MS);
    const timedOut = await Promise.race([
      inflight.then(() => false).catch(() => false),
      timeout.promise,
    ]);
    if (timedOut) this.settleTurn("cancelled");
    return { ok: true };
  }

  async close(): Promise<void> {
    if (this.exitRecord) return;
    try {
      this.notify("session/cancel", { sessionId: this.sessionId });
    } catch {}
    try {
      this.child.stdin?.end();
    } catch {}
    try {
      this.child.kill("SIGTERM");
    } catch {}
    if (this.exitRecord) return;
    const done = Promise.withResolvers<void>();
    const timer = setTimeout(() => done.resolve(), 5_000);
    this.exitListeners.add(() => {
      clearTimeout(timer);
      done.resolve();
    });
    await done.promise;
  }
}

export function createAcpWorker(options: AcpWorkerOptions): AcpWorker {
  return new AcpWorker(options);
}

export { acpLoadOrNewSession } from "./acp-handshake.ts";
