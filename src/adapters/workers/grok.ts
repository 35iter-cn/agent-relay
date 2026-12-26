import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  HANDSHAKE_MS,
  STDERR_CAP,
  contentOf,
  createAcpWorker,
  acpLoadOrNewSession,
  type AcpWorker,
} from "./acp.ts";
import type { AcpHandshakeApi } from "./acp-contract.ts";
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
import { INTERACTION_REQUEST } from "../../application/contracts/workers.ts";
import { ASK_DECLINE_OUTCOME, ASK_METHODS } from "./contract.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { Log } from "../../application/contracts/config.ts";
import type {
  TimerHandle,
  WorkerExit,
  WorkerFactoryOptions,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener, WorkerRecord } from "./types.ts";

type Frame = Record<string, unknown>;
const rec = (value: unknown): Frame => (value && typeof value === "object" ? (value as Frame) : {});

const GROK_DEFAULT_ARGS = ["--no-auto-update", "agent", "--always-approve", "stdio"];
const GROK_PROMPT_COMPLETE_METHODS = ["session/prompt_complete", "_x.ai/session/prompt_complete"];
/** A slot between open() and prompt() belongs to this acquire, not to recycling. */
const CLAIM_TTL_MS = 60_000;

type PoolSlot = {
  key: unknown;
  idleSince: number | null;
  promptBusy: boolean;
  promptGeneration: number;
  turnOpen: boolean;
  firstContentAt: number | null;
  lastActivityAt: number | null;
  running: boolean;
  wake: boolean;
  assistantText: string;
  turnHadText: boolean;
  claimedAt?: number | null;
  listeners: Set<WorkerListener>;
  /** Resolved when the slot settles (terminal, cancel, or process exit). */
  settleWaiters: Set<() => void>;
};

interface PendingEntry {
  resolve: (value: Record<string, unknown> | null) => void;
  reject: (reason: unknown) => void;
  timer: TimerHandle | null;
  method: string;
}

interface PoolHandshakeApi {
  request: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown> | null>;
  notify: (method: string, params?: Record<string, unknown>) => boolean;
  log: Log;
  cwd: string;
  resumeSessionId: string | null;
  setSessionId: (id: string | null) => void;
  pool?: boolean;
}

type GrokPoolHandshake = (api: PoolHandshakeApi) => Promise<Record<string, unknown> | null>;
type PoolPromptInput = WorkerPromptInput & { sessionId: string };
type ByKeyMap = Map<unknown, { poolId: string; sessionId: string }>;
type GrokWorkerOptions = WorkerFactoryOptions & { byKey?: ByKeyMap | null };

const POOL_MAX_SESSIONS = 3;
const POOL_MAX_AGE_MS = 4 * 3_600_000;

/**
 * Grok ACP worker: `grok agent --always-approve stdio`.
 * Cancel = notification `session/cancel`. Steer mid-turn is degraded (queued).
 */
export class GrokWorker implements WorkerHandle {
  [key: string]: unknown;
  readonly mode = "acp";
  readonly kind = "grok";
  readonly pid: number | null;
  readonly session: unknown;
  private readonly worker: AcpWorker;

  get steerMode(): string {
    return this.worker.steerMode;
  }

  constructor({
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
  }: WorkerFactoryOptions = {}) {
    this.worker = createAcpWorker({
      kind: "grok",
      bin,
      session,
      cwd,
      env,
      log,
      deps,
      handshakeMs,
      args,
      defaultArgs: GROK_DEFAULT_ARGS,
      resumeSessionId,
      // Grok also emits a vendor alias for prompt completion.
      promptCompleteMethods: GROK_PROMPT_COMPLETE_METHODS,
      handshake: this.handshake.bind(this),
    });
    this.pid = this.worker.pid ?? null;
    this.session = session;
  }

  private async handshake({
    request,
    log,
    cwd,
    resumeSessionId,
    setSessionId,
    setSteering,
  }: AcpHandshakeApi): Promise<string> {
    const init = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    });
    const initMeta = init && typeof init._meta === "object" ? (init._meta as Frame) : {};
    const steering =
      initMeta.steering && typeof initMeta.steering === "object"
        ? (initMeta.steering as Frame)
        : {};
    setSteering?.(Boolean(steering.supported));
    const auth = await request("authenticate", {
      methodId: "cached_token",
      _meta: { headless: true },
    }).catch((error: unknown) => {
      log("warn", "acp-auth", errorMessage(error));
      return null;
    });
    if (auth?.error) {
      const authError = auth.error && typeof auth.error === "object" ? (auth.error as Frame) : {};
      throw new Error(String(authError.message ?? auth.error));
    }
    return acpLoadOrNewSession({
      request,
      log,
      cwd,
      resumeSessionId,
      setSessionId,
      sessionNewParams: (dir: string) => ({
        cwd: dir,
        mcpServers: [],
        _meta: { yoloMode: true },
      }),
    });
  }

  exited(): WorkerExit | null {
    return this.worker.exited();
  }

  kill(signal: string): unknown {
    return this.worker.kill(signal);
  }

  stderrTail(limit: number = 1024): string {
    return this.worker.stderrTail(limit);
  }

  write(record: Record<string, unknown>): boolean {
    return this.worker.write(record);
  }

  command(type: string): Promise<unknown> {
    return this.worker.command(type);
  }

  onEvent(listener: WorkerListener): () => boolean {
    return this.worker.onEvent(listener);
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    return this.worker.onExit(listener);
  }

  state(): Promise<WorkerStateSnapshot> {
    return this.worker.state();
  }

  prompt(opts: WorkerPromptInput): Promise<string> {
    return this.worker.prompt(opts);
  }

  steer(opts: WorkerPromptInput): Promise<string | null> {
    return this.worker.steer(opts);
  }

  abort(): Promise<unknown> {
    return this.worker.abort();
  }

  close(): Promise<unknown> {
    return this.worker.close();
  }
}

export function createGrokWorker(options: WorkerFactoryOptions = {}): GrokWorker {
  return new GrokWorker(options);
}

export class GrokPool {
  [key: string]: unknown;
  readonly id: string;
  readonly kind = "grok";
  readonly bin: string;
  pid: number | null = null;
  openedAt = 0;
  readonly maxSessions: number;
  readonly maxAgeMs: number;
  private readonly spawn: typeof spawnProcess;
  private readonly args: string[] | null;
  private readonly defaultArgs: string[];
  private readonly cwd: string | undefined;
  private readonly env: Record<string, string>;
  private readonly log: Log;
  private readonly now: () => number;
  private readonly handshakeMs: number;
  private readonly handshake: GrokPoolHandshake;
  /** External byKey map shared across pools (key → { poolId, sessionId }). */
  private readonly byKey: ByKeyMap | null;
  private readonly completeMethods: Set<string>;
  private readonly slotMap = new Map<string, PoolSlot>();
  private readonly closingSessions = new Map<
    string,
    Promise<{ sessionId: string; closed: boolean; supported: boolean }>
  >();
  private readonly parentMap = new Map<string, string>();
  private readonly pending = new Map<number, PendingEntry>();
  /** One warning per (session, reason): a drop storm must not become a log storm. */
  private readonly droppedOnce = new Map<string, Set<string>>();
  private readonly exitListeners = new Set<(exited: WorkerExit) => void>();
  private readonly globalListeners = new Set<WorkerListener>();
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private stderr = "";
  private seq = 0;
  private exitRecord: WorkerExit | null = null;
  private ready: Promise<boolean> | null = null;
  private closeSupported = false;
  private steeringSupported = false;
  private closed = false;
  private pendingOpens = 0;
  private pendingNewOpens = 0;

  get slots(): Map<string, PoolSlot> {
    return this.slotMap;
  }

  get childToParent(): Map<string, string> {
    return this.parentMap;
  }

  get supportsClose(): boolean {
    return this.closeSupported;
  }

  /** True when the harness advertises `_meta.steering` (opencode does). */
  get supportsSteering(): boolean {
    return this.steeringSupported;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  canOpen(): boolean {
    return (
      !this.closed && !this.exited() && this.slotMap.size + this.pendingNewOpens < this.maxSessions
    );
  }

  hasSession(sessionId: string): boolean {
    return !this.closed && !this.exited() && this.slotMap.has(sessionId);
  }

  constructor(options: GrokWorkerOptions = {}) {
    const deps = options.deps ?? {};
    this.spawn = (deps.spawn as typeof spawnProcess | undefined) ?? spawnProcess;
    this.id = options.poolId ?? `pool-grok-${randomUUID().slice(0, 8)}`;
    this.bin = options.bin ?? "grok";
    this.maxSessions = Number(deps.maxSessions ?? POOL_MAX_SESSIONS);
    this.maxAgeMs = Number(deps.maxAgeMs ?? POOL_MAX_AGE_MS);
    this.args = options.args ?? null;
    this.defaultArgs = options.defaultArgs ?? GROK_DEFAULT_ARGS;
    this.cwd = options.cwd;
    this.env = options.env ?? {};
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.handshakeMs = options.handshakeMs ?? HANDSHAKE_MS;
    this.byKey = options.byKey ?? null;
    this.completeMethods = new Set(options.promptCompleteMethods ?? GROK_PROMPT_COMPLETE_METHODS);
    this.handshake =
      (options.handshake as GrokPoolHandshake | undefined) ?? this.defaultHandshake.bind(this);
  }

  private async defaultHandshake({ request, log }: PoolHandshakeApi): Promise<Frame | null> {
    const init = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    });
    await request("authenticate", {
      methodId: "cached_token",
      _meta: { headless: true },
    }).catch((error: unknown) => {
      log("warn", "acp-auth", errorMessage(error));
      return null;
    });
    return init;
  }

  private ensureProcess(): Promise<boolean> {
    if (this.ready) return this.ready;
    if (this.closed) return Promise.reject(new Error("acp-pool-closed"));
    const child = this.spawn(this.bin, this.args ?? this.defaultArgs, {
      cwd: this.cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: this.env,
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    this.pid = child.pid ?? null;
    this.openedAt = this.now();
    this.exitRecord = null;
    this.attachProcess(child);
    this.ready = this.initializeProcess();
    return this.ready;
  }

  private attachProcess(child: ChildProcessWithoutNullStreams): void {
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk: unknown) => {
      this.stderr = `${this.stderr}${String(chunk)}`.slice(-STDERR_CAP);
    });
    child.stdin?.on?.("error", (error: unknown) =>
      this.log("warn", "acp-pool-stdin", String(error instanceof Error ? error.message : error)),
    );
    child.on("error", (error: unknown) =>
      this.log("warn", "acp-pool-spawn", String(error instanceof Error ? error.message : error)),
    );
    child.on("exit", (code: number | null, signal: string | null) => {
      const exited: WorkerExit = { code, signal };
      this.exitRecord = exited;
      for (const [, waiting] of this.pending) {
        clearTimeout(waiting.timer ?? undefined);
        waiting.reject(new Error(`acp-exit ${code ?? signal ?? ""}`.trim()));
      }
      this.pending.clear();
      for (const listener of [...this.exitListeners]) listener(exited);
    });
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk: unknown) => {
      this.buffer += String(chunk);
      let index = this.buffer.indexOf("\n");
      while (index >= 0) {
        this.handleLine(this.buffer.slice(0, index));
        this.buffer = this.buffer.slice(index + 1);
        index = this.buffer.indexOf("\n");
      }
    });
  }

  private async initializeProcess(): Promise<boolean> {
    const result = await this.handshake({
      request: this.request.bind(this),
      notify: this.notify.bind(this),
      log: this.log,
      cwd: this.cwd ?? process.cwd(),
      resumeSessionId: null,
      setSessionId: () => {},
      pool: true,
    });
    // Handshake may return the initialize result; capabilities live under agentCapabilities.
    if (result && typeof result === "object") {
      const caps = (
        result.agentCapabilities && typeof result.agentCapabilities === "object"
          ? result.agentCapabilities
          : result
      ) as Frame;
      const sessionCaps =
        caps.sessionCapabilities && typeof caps.sessionCapabilities === "object"
          ? (caps.sessionCapabilities as Frame)
          : {};
      const topCaps =
        result.sessionCapabilities && typeof result.sessionCapabilities === "object"
          ? (result.sessionCapabilities as Frame)
          : {};
      this.closeSupported = Boolean(sessionCaps.close ?? topCaps.close);
      const meta = result._meta && typeof result._meta === "object" ? (result._meta as Frame) : {};
      const steering =
        meta.steering && typeof meta.steering === "object" ? (meta.steering as Frame) : {};
      this.steeringSupported = Boolean(steering.supported);
    }
    return true;
  }

  async open({
    resumeSessionId = null,
    key = null,
  }: { resumeSessionId?: string | null; key?: unknown } = {}): Promise<{
    sessionId: string;
    poolId: string;
  }> {
    let reusingOpenSlot = Boolean(resumeSessionId && this.slotMap.has(resumeSessionId));
    this.pendingOpens += 1;
    if (!reusingOpenSlot) this.pendingNewOpens += 1;
    try {
      if (!reusingOpenSlot && this.slotMap.size + this.pendingNewOpens > this.maxSessions) {
        throw new Error(`acp-pool-full maxSessions=${this.maxSessions}`);
      }
      await this.ensureProcess();
      // If resuming an already-open slot, reuse.
      if (resumeSessionId && this.slotMap.has(resumeSessionId)) {
        const slot = this.slotMap.get(resumeSessionId)!;
        if (key) slot.key = key;
        slot.idleSince = this.now();
        slot.claimedAt = this.now();
        if (this.byKey && key) this.byKey.set(key, { poolId: this.id, sessionId: resumeSessionId });
        return { sessionId: resumeSessionId, poolId: this.id };
      }
      if (reusingOpenSlot) {
        reusingOpenSlot = false;
        this.pendingNewOpens += 1;
        if (this.slotMap.size + this.pendingNewOpens > this.maxSessions) {
          throw new Error(`acp-pool-full maxSessions=${this.maxSessions}`);
        }
      }
      const closing = resumeSessionId ? this.closingSessions.get(resumeSessionId) : null;
      if (closing) await closing;
      let sessionId: string | null = null;
      if (resumeSessionId) {
        const loaded = await this.request("session/load", {
          cwd: this.cwd ?? process.cwd(),
          sessionId: resumeSessionId,
          mcpServers: [],
        }).catch((error: unknown) => {
          this.log("warn", "acp-pool-load", String(error instanceof Error ? error.message : error));
          return null;
        });
        if (loaded && !loaded.error) {
          const loadedSession =
            loaded.session && typeof loaded.session === "object" ? (loaded.session as Frame) : {};
          sessionId = String(loaded.sessionId ?? loadedSession.sessionId ?? resumeSessionId);
        } else {
          this.log("warn", "acp-pool-load-fallback-new", resumeSessionId);
        }
      }
      if (!sessionId) {
        // Prefer harness-specific session/new via handshake helper shape.
        const created = await this.request("session/new", {
          cwd: this.cwd ?? process.cwd(),
          mcpServers: [],
          _meta: { yoloMode: true },
        });
        const createdSession =
          created?.session && typeof created.session === "object" ? (created.session as Frame) : {};
        const rawId = created?.sessionId ?? createdSession.sessionId ?? null;
        sessionId = rawId == null ? null : String(rawId);
      }
      if (!sessionId) throw new Error("acp pool open returned no sessionId");
      this.ensureSlot(sessionId, key).claimedAt = this.now();
      if (this.byKey && key) this.byKey.set(key, { poolId: this.id, sessionId });
      return { sessionId, poolId: this.id };
    } finally {
      this.pendingOpens -= 1;
      if (!reusingOpenSlot) this.pendingNewOpens -= 1;
    }
  }

  write(record: Record<string, unknown>): boolean {
    if (this.exitRecord || !this.child?.stdin?.writable) return false;
    this.child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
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
    const reqId = (this.seq += 1);
    const timeout = timeoutMs === undefined ? this.handshakeMs : timeoutMs;
    const bounded = Number.isFinite(timeout) && timeout > 0;
    const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown> | null>();
    const timer = bounded
      ? setTimeout(() => {
          this.pending.delete(reqId);
          reject(new Error(`acp-timeout ${method}`));
        }, timeout)
      : null;
    this.pending.set(reqId, { resolve, reject, timer, method });
    try {
      if (!this.write({ jsonrpc: "2.0", id: reqId, method, params })) {
        clearTimeout(timer ?? undefined);
        this.pending.delete(reqId);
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

  private emitFor(sessionId: string | null | undefined, record: WorkerRecord): void {
    const slot = sessionId ? this.slotMap.get(sessionId) : undefined;
    if (slot) {
      for (const listener of slot.listeners) {
        try {
          listener(record);
        } catch (error) {
          this.log("warn", "acp-pool-listener", errorMessage(error));
        }
      }
    }
    for (const listener of this.globalListeners) {
      try {
        listener({ sessionId, ...record });
      } catch (error) {
        this.log("warn", "acp-pool-global", errorMessage(error));
      }
    }
  }

  private ensureSlot(sessionId: string, key: unknown = null): PoolSlot {
    let slot = this.slotMap.get(sessionId);
    if (!slot) {
      slot = {
        key,
        idleSince: this.now(),
        promptBusy: false,
        promptGeneration: 0,
        turnOpen: false,
        firstContentAt: null,
        lastActivityAt: null,
        running: false,
        wake: false,
        assistantText: "",
        turnHadText: false,
        listeners: new Set<WorkerListener>(),
        settleWaiters: new Set<() => void>(),
      };
      this.slotMap.set(sessionId, slot);
    } else if (key && !slot.key) {
      slot.key = key;
    }
    return slot;
  }

  private resolveParentSessionId(rawId: unknown): string | null {
    if (!rawId) return null;
    const id = String(rawId);
    return this.parentMap.get(id) ?? (this.slotMap.has(id) ? id : null);
  }

  private closeAssistantMessage(slot: PoolSlot, sessionId: string, reason: string): void {
    if (!slot.assistantText) return;
    this.emitFor(sessionId, {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: slot.assistantText }],
        stopReason: reason,
      },
    });
    slot.assistantText = "";
    this.emitFor(sessionId, { type: "message_start", message: { role: "assistant" } });
  }

  private touchActivity(sessionId: string): void {
    const slot = this.slotMap.get(sessionId);
    if (!slot) return;
    slot.lastActivityAt = this.now();
    this.emitFor(sessionId, { type: "session_activity" });
  }

  private dropFrame(sessionId: unknown, kind: unknown, reason: string): void {
    const sid = String(sessionId ?? "none");
    let seen = this.droppedOnce.get(sid);
    if (!seen) {
      seen = new Set();
      this.droppedOnce.set(sid, seen);
    }
    if (seen.has(reason)) return;
    seen.add(reason);
    this.log("warn", "acp-pool-frame-dropped", `${sid} ${reason} ${kind ?? "unknown"}`);
  }

  private handleUpdate(rawSessionId: unknown, rawUpdate: unknown): void {
    if (!rawUpdate || typeof rawUpdate !== "object") return;
    const update = rawUpdate as Frame;
    const sessionId = rawSessionId == null ? null : String(rawSessionId);
    const mappedParent = sessionId ? this.parentMap.get(sessionId) : undefined;
    if (mappedParent) {
      this.touchActivity(mappedParent);
      return;
    }
    const slot = sessionId ? this.slotMap.get(sessionId) : undefined;
    const nestedSession = update.sessionId == null ? null : String(update.sessionId);
    if (slot && nestedSession && nestedSession !== sessionId) {
      this.parentMap.set(nestedSession, sessionId ?? "");
      this.touchActivity(sessionId ?? "");
      return;
    }
    if (!slot || !sessionId) {
      this.dropFrame(sessionId, sessionUpdateKind(update), "unknown-session");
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
        slot.firstContentAt = this.now();
        this.emitFor(sessionId, { type: "turn_start" });
        this.emitFor(sessionId, { type: "message_start", message: { role: "assistant" } });
      }
      if (chunk) {
        slot.assistantText += String(chunk);
        slot.turnHadText = true;
        slot.lastActivityAt = this.now();
        this.emitFor(sessionId, {
          type: "message_update",
          message: { role: "assistant", content: [{ type: "text", text: slot.assistantText }] },
        });
      }
      return;
    }
    if (updateKind === "tool_call" || updateKind === "tool_call_update") {
      if (updateKind === "tool_call") this.closeAssistantMessage(slot, sessionId, "toolUse");
      if (!slot.turnOpen) {
        slot.turnOpen = true;
        slot.firstContentAt = this.now();
        this.emitFor(sessionId, { type: "turn_start" });
      }
      slot.lastActivityAt = this.now();
      this.emitFor(sessionId, {
        type: "message_update",
        message: { role: "assistant", content: [] },
        tool: update,
      });
      return;
    }
    if (updateKind === "agent_thought_chunk" || updateKind === "plan") {
      if (!slot.turnOpen) {
        slot.turnOpen = true;
        slot.firstContentAt = this.now();
        this.emitFor(sessionId, { type: "turn_start" });
      }
      slot.lastActivityAt = this.now();
    }
  }

  private settleTurn(
    sessionId: string | null | undefined,
    stopReason: string = "end_turn",
    detail: { via?: unknown; promptId?: unknown } = {},
  ): void {
    const parentId =
      this.resolveParentSessionId(sessionId) ?? (sessionId == null ? null : String(sessionId));
    if (!parentId) return;
    const slot = this.slotMap.get(parentId);
    if (!slot) return;
    const reason =
      stopReason === "cancelled" || stopReason === "cancel"
        ? "aborted"
        : stopReason === "end_turn"
          ? "stop"
          : stopReason;
    const chars = slot.assistantText.length;
    if (slot.assistantText) {
      this.emitFor(parentId, {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: slot.assistantText }],
          stopReason: reason,
        },
      });
    }
    if (slot.turnOpen) this.emitFor(parentId, { type: "turn_end" });
    slot.turnOpen = false;
    slot.promptBusy = false;
    slot.running = false;
    slot.idleSince = this.now();
    slot.firstContentAt = null;
    slot.assistantText = "";
    slot.turnHadText = false;
    this.emitFor(parentId, {
      type: "agent_settled",
      stopReason: reason,
      aborted: reason === "aborted",
      chars,
      via: detail.via ?? null,
      promptId: detail.promptId ?? null,
    });
    for (const done of [...(slot.settleWaiters ?? [])]) done();
  }

  private handleMessage(rawMsg: unknown): void {
    if (!rawMsg || typeof rawMsg !== "object") return;
    const msg = rawMsg as Frame;
    const params = rec(msg.params);
    const updateParam = rec(params.update);
    const rawParamsSession = params.sessionId ?? updateParam.sessionId ?? null;
    const sidHint = rawParamsSession == null ? null : String(rawParamsSession);
    const parentHint = this.resolveParentSessionId(sidHint) ?? sidHint;
    const slotHint = parentHint ? this.slotMap.get(parentHint) : null;
    if (
      !slotHint?.promptBusy &&
      shouldJournalAcpWire(msg) &&
      msg.method !== "session/request_permission"
    ) {
      const target =
        parentHint && this.slotMap.has(parentHint)
          ? parentHint
          : ([...this.slotMap.keys()][0] ?? null);
      if (target) {
        this.emitFor(target, {
          type: "acp_wire",
          promptBusy: false,
          ...summarizeAcpWire(msg, { completeMethods: this.completeMethods }),
        });
      } else {
        this.log(
          "info",
          "acp-wire-unmapped",
          JSON.stringify(summarizeAcpWire(msg, { completeMethods: this.completeMethods })),
        );
      }
    }
    const turnDone = turnCompletedFromWire(msg);
    if (turnDone) {
      const sid =
        this.resolveParentSessionId(turnDone.sessionId) ?? turnDone.sessionId ?? parentHint;
      const slot = sid ? this.slotMap.get(sid) : slotHint;
      if (slot && !slot.promptBusy) {
        this.settleTurn(sid, turnDone.stopReason, {
          via: "turn_completed",
          promptId: turnDone.promptId,
        });
        return;
      }
    }
    const turnResult = turnResultFromWire(msg);
    if (turnResult) {
      const sid =
        this.resolveParentSessionId(turnResult.sessionId) ?? turnResult.sessionId ?? parentHint;
      const slot = sid ? this.slotMap.get(sid) : slotHint;
      if (slot && !slot.promptBusy && slot.turnHadText) {
        this.settleTurn(sid, "end_turn", { via: "usage_update" });
        return;
      }
    }
    if (msg.method === "session/update") {
      const rawSid = params.sessionId ?? updateParam.sessionId ?? null;
      this.handleUpdate(rawSid, params.update ?? params);
      return;
    }
    if (typeof msg.method === "string" && this.completeMethods.has(msg.method)) {
      const sid = params.sessionId == null ? null : String(params.sessionId);
      this.settleTurn(sid, String(params.stopReason ?? "end_turn"), {
        via: "complete",
        promptId: params.promptId ?? null,
      });
      return;
    }
    if (msg.method && msg.id != null) {
      this.handleServerRequest(msg, parentHint);
      return;
    }
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const waiting = this.pending.get(msg.id);
      if (!waiting) return;
      this.pending.delete(msg.id);
      clearTimeout(waiting.timer ?? undefined);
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

  private handleServerRequest(msg: Frame, sidHint: string | null | undefined): void {
    const params = rec(msg.params);
    if (msg.method === "session/request_permission") {
      const choice = choosePermissionOption(params.options);
      const selectedOptionId = choice?.optionId ?? null;
      const summary = summarizeAcpWire(msg, {
        completeMethods: this.completeMethods,
        selectedOptionId,
        selectedOptionKind: choice?.kind ?? null,
      });
      const meta = rec(params._meta);
      const rawSidValue = params.sessionId ?? meta.requestingSessionId ?? sidHint ?? null;
      const rawSid = rawSidValue == null ? null : String(rawSidValue);
      const sid = this.resolveParentSessionId(rawSid) ?? rawSid;
      const slot = sid ? this.slotMap.get(sid) : null;
      if (slot && sid)
        this.emitFor(sid, { type: "acp_wire", promptBusy: Boolean(slot.promptBusy), ...summary });
      else this.log("info", "acp-wire-unmapped", JSON.stringify(summary));
      this.write({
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
      const sid = this.resolveParentSessionId(raw) ?? raw;
      const event: WorkerRecord = {
        type: INTERACTION_REQUEST,
        kind: "question",
        requestId: String(msg.id),
        method: String(msg.method),
        toolCallId: params.toolCallId ?? null,
        questionCount: Array.isArray(params.questions) ? params.questions.length : null,
        declinedWith: ASK_DECLINE_OUTCOME,
      };
      if (sid && this.slotMap.has(sid)) this.emitFor(sid, event);
      else
        this.log("warn", "ask-unmapped", JSON.stringify({ method: event.method, sessionId: raw }));
      this.write({ jsonrpc: "2.0", id: msg.id, result: { outcome: ASK_DECLINE_OUTCOME } });
      return;
    }
    this.write({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `method not found: ${String(msg.method)}` },
    });
  }

  private handleLine(line: string): void {
    const text = line.replace(/\r$/, "");
    if (!text) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch (error) {
      this.log("warn", "acp-pool-frame", errorMessage(error));
      return;
    }
    this.handleMessage(msg);
  }

  exited(): boolean {
    return this.exitRecord !== null;
  }

  stderrTail(limit: number = 1024): string {
    return this.stderr.slice(-limit);
  }

  kill(signal: string): unknown {
    return this.child?.kill(signal as NodeJS.Signals);
  }

  async prompt({ sessionId, text, images }: PoolPromptInput): Promise<string> {
    await this.ensureProcess();
    const slot = sessionId == null ? undefined : this.slotMap.get(String(sessionId));
    if (!slot) throw new Error(`acp-pool unknown session ${sessionId}`);
    slot.claimedAt = null;
    slot.assistantText = "";
    slot.turnOpen = false;
    slot.firstContentAt = null;
    slot.turnHadText = false;
    slot.promptBusy = true;
    slot.promptGeneration += 1;
    const promptGeneration = slot.promptGeneration;
    slot.running = true;
    slot.idleSince = null;
    this.emitFor(sessionId, { type: "turn_waiting" });
    const result = await this.request(
      "session/prompt",
      { sessionId, prompt: contentOf(text, images) },
      0,
    );
    if (
      this.slotMap.get(String(sessionId)) !== slot ||
      slot.promptGeneration !== promptGeneration ||
      !slot.promptBusy
    ) {
      this.log("info", "stale-rpc-dropped", `${sessionId} ${promptGeneration}`);
      return "started";
    }
    const stopReason = String(result?.stopReason ?? result?.stop_reason ?? "end_turn");
    const meta = result && typeof result._meta === "object" ? (result._meta as Frame) : {};
    this.settleTurn(sessionId, stopReason, { via: "rpc", promptId: meta.promptId ?? null });
    return "started";
  }

  async steer({ sessionId, text, images }: PoolPromptInput): Promise<string | null> {
    await this.ensureProcess();
    const slot = sessionId == null ? undefined : this.slotMap.get(String(sessionId));
    if (!slot) throw new Error(`acp-pool unknown session ${sessionId}`);
    if (!slot.promptBusy) {
      await this.request("session/prompt", { sessionId, prompt: contentOf(text, images) }, 0);
      return "started";
    }
    const prompt = contentOf(text, images);
    if (this.supportsSteering) {
      // Non-standard extension opencode advertises in `_meta.steering`.
      const result = await this.request("_session/steering", { sessionId, prompt }, 30_000);
      return result?.outcome === "injected" ? "steered" : null;
    }
    // ACP v1 allows one active prompt per session: a second `session/prompt` is
    // refused, not queued. Return null so core cancels or queues instead of
    // recording a delivery that never happened.
    this.log("warn", "steer-degraded", sessionId);
    return null;
  }

  /** Cancel notification only: the turn settles when the agent sends its terminal. */
  cancelSession(sessionId: string): { ok: boolean } {
    this.notify("session/cancel", { sessionId });
    return { ok: true };
  }

  waitSettled(sessionId: string, timeoutMs: number = 30_000): Promise<boolean> {
    const slot = sessionId == null ? undefined : this.slotMap.get(String(sessionId));
    if (!slot) return Promise.resolve(true);
    if (!slot.running && !slot.promptBusy) return Promise.resolve(true);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      slot.settleWaiters.delete(done);
      resolve(true);
    };
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        slot.settleWaiters.delete(done);
        resolve(false);
      },
      Math.max(1, timeoutMs),
    );
    timer.unref?.();
    slot.settleWaiters.add(done);
    return promise;
  }

  hasOtherRunning(sessionId: string): boolean {
    return [...this.slotMap.entries()].some(
      ([sid, slot]) => sid !== sessionId && (slot.running || slot.promptBusy || slot.wake),
    );
  }

  async state({ sessionId }: { sessionId?: unknown } = {}): Promise<WorkerStateSnapshot> {
    await this.ensureProcess();
    if (!sessionId) return { poolId: this.id, pid: this.pid, slots: this.slotMap.size };
    const slot = sessionId == null ? undefined : this.slotMap.get(String(sessionId));
    return {
      sessionId: sessionId == null ? null : String(sessionId),
      poolId: this.id,
      isStreaming: Boolean(slot?.promptBusy),
      messageCount: 0,
      pendingMessageCount: 0,
    };
  }

  async closeSession(sessionId: string): Promise<{
    sessionId: string;
    closed: boolean;
    supported: boolean;
  }> {
    const existing = this.closingSessions.get(sessionId);
    if (existing) return existing;
    const slot = sessionId == null ? undefined : this.slotMap.get(String(sessionId));
    if (!slot) {
      const result = { sessionId, closed: false, supported: this.supportsClose };
      this.log(
        "info",
        "pool-slot-close",
        `poolId=${this.id} sessionId=${sessionId} closed=false supported=${result.supported}`,
      );
      return result;
    }
    this.slotMap.delete(sessionId);
    if (this.byKey && slot.key) this.byKey.delete(slot.key);
    for (const [childId, parentId] of [...this.parentMap.entries()]) {
      if (parentId === sessionId || childId === sessionId) this.parentMap.delete(childId);
    }
    const closing = (async () => {
      let closed = false;
      if (this.supportsClose) {
        // session/close is a JSON-RPC request in ACP: wait for the agent before dropping the slot.
        closed = await this.request("session/close", { sessionId }, 5_000)
          .then(() => true)
          .catch((error: unknown) => {
            this.log("warn", "acp-pool-close", errorMessage(error));
            return false;
          });
      }
      this.log(
        "info",
        "pool-slot-close",
        `poolId=${this.id} sessionId=${sessionId} closed=${closed} supported=${this.supportsClose}`,
      );
      return { sessionId, closed, supported: this.supportsClose };
    })();
    this.closingSessions.set(sessionId, closing);
    try {
      return await closing;
    } finally {
      this.closingSessions.delete(sessionId);
    }
  }

  setWakeBusy(sessionId: string, busy: unknown): void {
    const slot = sessionId == null ? undefined : this.slotMap.get(String(sessionId));
    if (slot) slot.wake = Boolean(busy);
  }

  busy(): boolean {
    if (this.pendingOpens > 0) return true;
    if (this.closingSessions.size > 0) return true;
    return [...this.slotMap.values()].some(
      (slot) =>
        slot.running ||
        slot.promptBusy ||
        slot.wake ||
        Boolean(slot.claimedAt && this.now() - slot.claimedAt < CLAIM_TTL_MS),
    );
  }

  async recycle(): Promise<unknown> {
    for (const sid of [...this.slotMap.keys()]) await this.closeSession(sid);
    return this.close();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.exitRecord || !this.child) {
      this.ready = null;
      this.child = null;
      this.pid = null;
      return;
    }
    try {
      this.child.stdin?.end();
    } catch {}
    try {
      this.child.kill("SIGTERM");
    } catch {}
    const done = Promise.withResolvers<void>();
    if (this.exitRecord) {
      done.resolve();
    } else {
      const timer = setTimeout(() => done.resolve(), 5_000);
      this.exitListeners.add(() => {
        clearTimeout(timer);
        done.resolve();
      });
    }
    await done.promise;
    this.ready = null;
    this.child = null;
    this.pid = null;
  }

  onEvent(sessionId: string | WorkerListener, fn: WorkerListener): () => boolean {
    if (typeof sessionId === "function") {
      this.globalListeners.add(sessionId);
      return () => this.globalListeners.delete(sessionId);
    }
    const slot = this.slotMap.get(sessionId) ?? this.ensureSlot(sessionId);
    slot.listeners.add(fn);
    return () => slot.listeners.delete(fn);
  }

  onExit(fn: (exited: WorkerExit) => void): () => boolean {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  /** Worker-shaped facade for one slot so core can keep acquireWorker semantics. */
  sessionWorker(sessionId: string, key: unknown = null): GrokSessionWorker {
    this.ensureSlot(sessionId, key);
    return new GrokSessionWorker(this, sessionId, key);
  }
}

export class GrokSessionWorker implements WorkerHandle {
  [key: string]: unknown;
  readonly mode = "acp";
  readonly kind: string;
  get pid(): number | null {
    return this.pool.pid;
  }
  get poolId(): string {
    return this.pool.id;
  }
  readonly acpSessionId: string;
  readonly session: unknown;
  private readonly pool: GrokPool;

  /** `native` when the harness advertises `_meta.steering`; `none` means ACP refuses a second prompt. */
  get steerMode(): string {
    return this.pool.supportsSteering ? "native" : "none";
  }

  constructor(pool: GrokPool, sessionId: string, key: unknown = null) {
    this.pool = pool;
    this.kind = pool.kind;
    this.acpSessionId = sessionId;
    this.session = key;
  }

  exited(): boolean {
    return this.pool.exited();
  }

  kill(signal: string): unknown {
    return this.pool.kill(signal);
  }

  stderrTail(limit: number = 1024): string {
    return this.pool.stderrTail(limit);
  }

  async command(): Promise<unknown> {
    return { sessionId: this.acpSessionId };
  }

  onEvent(listener: WorkerListener): () => boolean {
    return this.pool.onEvent(this.acpSessionId, listener);
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    return this.pool.onExit(listener);
  }

  state(): Promise<WorkerStateSnapshot> {
    return this.pool.state({ sessionId: this.acpSessionId });
  }

  prompt(opts: WorkerPromptInput): Promise<string> {
    return this.pool.prompt({
      sessionId: this.acpSessionId,
      text: opts.text,
      images: opts.images,
    });
  }

  steer(opts: WorkerPromptInput): Promise<string | null> {
    return this.pool.steer({
      sessionId: this.acpSessionId,
      text: opts.text,
      images: opts.images,
    });
  }

  async abort(): Promise<unknown> {
    this.pool.cancelSession(this.acpSessionId);
    // Wait for the cancelled turn to answer; a new prompt before that is refused.
    await this.pool.waitSettled(this.acpSessionId, 10_000);
    return { ok: true };
  }

  waitSettled(timeoutMs: number = 30_000): Promise<boolean> {
    return this.pool.waitSettled(this.acpSessionId, timeoutMs);
  }

  hasOtherRunning(): boolean {
    return this.pool.hasOtherRunning(this.acpSessionId);
  }

  setWakeBusy(busy: unknown): void {
    this.pool.setWakeBusy(this.acpSessionId, busy);
  }

  async close(): Promise<void> {
    await this.pool.closeSession(this.acpSessionId);
  }
}

/** Build a grok-configured ACP pool. */
export function createGrokPool(options: GrokWorkerOptions = {}): GrokPool {
  return new GrokPool(options);
}

export class GrokPoolManager {
  private readonly pools = new Map<string, GrokPool>();
  private readonly defaults: GrokWorkerOptions;
  private readonly log: Log;
  private readonly now: () => number;

  constructor(options: GrokWorkerOptions = {}) {
    this.defaults = options;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
  }

  sessionWorker(options: GrokWorkerOptions = {}): GrokLazySessionWorker {
    return new GrokLazySessionWorker(this, options);
  }

  select(options: GrokWorkerOptions = {}): {
    pool: GrokPool;
    resumeSessionId: string | null;
    key: unknown;
  } {
    this.sweep();
    const resumeSessionId = options.resumeSessionId ?? null;
    const key = options.session ?? null;
    if (resumeSessionId) {
      for (const pool of this.pools.values()) {
        if (!pool.hasSession(resumeSessionId)) continue;
        return { pool, resumeSessionId, key };
      }
    }
    let pool = [...this.pools.values()].find((candidate) => candidate.canOpen());
    if (!pool) {
      pool = new GrokPool({
        ...this.defaults,
        ...options,
        bin: options.bin ?? this.defaults.bin ?? "grok",
        log: options.log ?? this.log,
        now: this.now,
        deps: { ...(this.defaults.deps ?? {}), ...(options.deps ?? {}) },
      });
      this.pools.set(pool.id, pool);
      this.log("info", "acp-pool-spawn", `poolId=${pool.id} kind=grok`);
    }
    return { pool, resumeSessionId, key };
  }

  async open(options: GrokWorkerOptions = {}): Promise<{ pool: GrokPool; sessionId: string }> {
    const { pool, resumeSessionId, key } = this.select(options);
    const opened = await pool.open({ resumeSessionId, key });
    return { pool, sessionId: opened.sessionId };
  }

  sweep(): void {
    for (const [poolId, pool] of [...this.pools.entries()]) {
      if (pool.slots.size === 0 && !pool.busy()) {
        this.pools.delete(poolId);
        pool.close().catch((error) => this.log("warn", "pool-close", errorMessage(error)));
        continue;
      }
      if (this.now() - pool.openedAt > pool.maxAgeMs && !pool.busy()) {
        this.pools.delete(poolId);
        this.log("info", "pool-recycle", `poolId=${poolId} slots=${pool.slots.size}`);
        pool.recycle().catch((error) => this.log("warn", "pool-recycle", errorMessage(error)));
      }
    }
  }

  async close(): Promise<void> {
    const live = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(live.map((pool) => pool.close().catch(() => {})));
  }
}

export class GrokLazySessionWorker implements WorkerHandle {
  [key: string]: unknown;
  readonly mode = "acp";
  readonly kind = "grok";
  readonly session: unknown;
  private readonly manager: GrokPoolManager;
  private readonly options: GrokWorkerOptions;
  private pool: GrokPool | null = null;
  private worker: GrokSessionWorker | null = null;
  private opening: Promise<GrokSessionWorker> | null = null;
  private openOperation: Promise<GrokSessionWorker> | null = null;
  private openFailed = false;
  private closeRequested = false;
  private readonly closeSignal: Promise<never>;
  private readonly rejectClose: (reason: unknown) => void;
  private readonly earlyListeners = new Set<WorkerListener>();
  private readonly earlyExitListeners = new Set<(exited: WorkerExit) => void>();
  private readonly earlyEventOffs = new Map<WorkerListener, () => boolean>();
  private readonly earlyExitOffs = new Map<(exited: WorkerExit) => void, () => boolean>();

  constructor(manager: GrokPoolManager, options: GrokWorkerOptions = {}) {
    this.manager = manager;
    this.options = options;
    this.session = options.session ?? null;
    const closed = Promise.withResolvers<never>();
    this.closeSignal = closed.promise;
    this.rejectClose = closed.reject;
    this.closeSignal.catch(() => {});
  }

  get pid(): number | null {
    return this.pool?.pid ?? null;
  }

  get poolId(): string | null {
    return this.pool?.id ?? null;
  }

  get acpSessionId(): string | null {
    return this.worker?.acpSessionId ?? null;
  }

  get steerMode(): string {
    return this.pool?.supportsSteering ? "native" : "none";
  }

  exited(): boolean {
    return (
      this.closeRequested ||
      this.openFailed ||
      Boolean(this.worker?.exited()) ||
      Boolean(this.pool?.exited())
    );
  }

  kill(signal: string): unknown {
    if (this.closeRequested || !this.worker) {
      this.requestClose();
      return undefined;
    }
    return this.pool?.kill(signal);
  }

  stderrTail(limit: number = 1024): string {
    return this.pool?.stderrTail(limit) ?? "";
  }

  async command(): Promise<unknown> {
    const worker = await this.readyFor();
    return worker.command();
  }

  onEvent(listener: WorkerListener): () => boolean {
    if (this.worker) return this.worker.onEvent(listener);
    if (this.closeRequested) return () => false;
    this.earlyListeners.add(listener);
    return () => {
      const removed = this.earlyListeners.delete(listener);
      const off = this.earlyEventOffs.get(listener);
      this.earlyEventOffs.delete(listener);
      return off ? off() : removed;
    };
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    if (this.worker) return this.worker.onExit(listener);
    if (this.closeRequested) return () => false;
    this.earlyExitListeners.add(listener);
    return () => {
      const removed = this.earlyExitListeners.delete(listener);
      const off = this.earlyExitOffs.get(listener);
      this.earlyExitOffs.delete(listener);
      return off ? off() : removed;
    };
  }

  async state(): Promise<WorkerStateSnapshot> {
    const worker = await this.readyFor();
    return worker.state();
  }

  async prompt(opts: WorkerPromptInput): Promise<string> {
    const worker = await this.readyFor();
    return worker.prompt(opts);
  }

  async steer(opts: WorkerPromptInput): Promise<string | null> {
    const worker = await this.readyFor();
    return worker.steer(opts);
  }

  async abort(): Promise<unknown> {
    if (!this.worker) {
      this.requestClose();
      return { ok: true };
    }
    return this.worker.abort();
  }

  waitSettled(timeoutMs: number = 30_000): Promise<boolean> {
    return this.worker ? this.worker.waitSettled(timeoutMs) : Promise.resolve(true);
  }

  hasOtherRunning(): boolean {
    return this.worker?.hasOtherRunning() ?? false;
  }

  setWakeBusy(busy: unknown): void {
    this.worker?.setWakeBusy(busy);
  }

  async close(): Promise<void> {
    this.requestClose();
    try {
      if (this.worker) await this.worker.close();
      else if (this.openOperation) await this.openOperation.catch(() => {});
    } finally {
      this.manager.sweep();
    }
  }

  private requestClose(): void {
    if (this.closeRequested) return;
    this.closeRequested = true;
    this.rejectClose(new Error("acp-worker-closed"));
    this.earlyListeners.clear();
    this.earlyExitListeners.clear();
  }

  private readyFor(): Promise<GrokSessionWorker> {
    if (this.closeRequested) return this.closeSignal;
    if (!this.opening) {
      const selected = this.manager.select(this.options);
      this.pool = selected.pool;
      const operation = selected.pool
        .open({ resumeSessionId: selected.resumeSessionId, key: selected.key })
        .then(async ({ sessionId }) => {
          if (this.closeRequested) {
            await selected.pool.closeSession(sessionId);
            throw new Error("acp-worker-closed");
          }
          const worker = selected.pool.sessionWorker(sessionId, this.session);
          this.worker = worker;
          for (const listener of this.earlyListeners) {
            const off = worker.onEvent(listener);
            this.earlyEventOffs.set(listener, off);
          }
          for (const listener of this.earlyExitListeners) {
            const off = worker.onExit(listener);
            this.earlyExitOffs.set(listener, off);
          }
          this.earlyListeners.clear();
          this.earlyExitListeners.clear();
          return worker;
        });
      this.openOperation = operation;
      this.opening = Promise.race([operation, this.closeSignal]);
      operation.catch(() => {
        this.openFailed = true;
        this.manager.sweep();
      });
    }
    return this.opening;
  }
}

const grokManagers = new Map<string, GrokPoolManager>();

function getGrokPoolManager(options: GrokWorkerOptions = {}): GrokPoolManager {
  const bin = options.bin ?? "grok";
  let manager = grokManagers.get(bin);
  if (!manager) {
    manager = new GrokPoolManager(options);
    grokManagers.set(bin, manager);
  }
  return manager;
}

export async function resetGrokPoolManagers(): Promise<void> {
  const live = [...grokManagers.values()];
  grokManagers.clear();
  await Promise.all(live.map((manager) => manager.close().catch(() => {})));
}

export function createGrokPooledWorker(options: GrokWorkerOptions = {}): GrokLazySessionWorker {
  return getGrokPoolManager(options).sessionWorker(options);
}
