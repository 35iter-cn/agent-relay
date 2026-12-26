import { spawn as spawnProcess, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { Log } from "../../application/contracts/config.ts";
import type {
  WorkerExit,
  WorkerFactoryOptions,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { WorkerListener, WorkerRecord } from "./types.ts";

const SERVER_STARTUP_MS = 30_000;
const STDERR_CAP = 8 * 1024;
const SSE_BACKOFF_START_MS = 1_000;
const SSE_BACKOFF_MAX_MS = 30_000;
const ABORT_SETTLE_MS = 10_000;
const ACTIVITY_THROTTLE_MS = 2_000;
const SEEN_CAP = 4_000;
const STOP_GRACE_MS = 5_000;

type Frame = Record<string, unknown>;
const rec = (value: unknown): Frame => (value && typeof value === "object" ? (value as Frame) : {});

interface OpencodeResponse {
  ok?: boolean;
  status?: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
  body?: {
    getReader?: () => {
      read(): Promise<{ value?: Uint8Array; done?: boolean }>;
    };
  } | null;
}

type OpencodeFetch = (url: string, init?: RequestInit) => Promise<OpencodeResponse>;

function filesOf(images?: WorkerPromptInput["images"]): Array<{ uri: string }> {
  return (images ?? []).map((image) => ({
    uri: image.path
      ? pathToFileURL(image.path).href
      : `data:${image.mimeType};base64,${image.data}`,
  }));
}

const ACTIVITY_TYPES: Record<string, true> = {
  "session.text.started": true,
  "session.text.delta": true,
  "session.step.started": true,
  "session.step.first-token": true,
  "session.step.streamed": true,
  "session.reasoning.started": true,
  "session.reasoning.delta": true,
  "session.reasoning.ended": true,
  "session.inbox.enqueued": true,
  "session.inbox.delivered": true,
  "session.inbox.cancelled": true,
  "session.shell.started": true,
  "session.shell.ended": true,
};

const STEP_FINISH_REASONS: Record<string, string> = {
  "tool-calls": "toolUse",
  stop: "stop",
  length: "length",
};

function stepStopReason(finish: unknown): string {
  const value = String(finish ?? "");
  return Object.hasOwn(STEP_FINISH_REASONS, value) ? STEP_FINISH_REASONS[value] : value;
}

type TurnState = {
  started: boolean;
  settled: boolean;
  replayed: boolean;
  texts: Map<string, string>;
  messageId: string | null;
  seq: number;
};

type SessionState = {
  sessionId: string;
  key: unknown;
  openedGeneration: number;
  promptBusy: boolean;
  wake: boolean;
  executing: boolean;
  aborting: boolean;
  turn: TurnState | null;
  listeners: Set<WorkerListener>;
  exitListeners: Set<(exited: WorkerExit) => void>;
  waiters: Set<(value?: boolean) => void>;
  toolNames: Map<string, string | null>;
  lastActivityEmittedAt: number;
};

async function pumpSse(
  response: OpencodeResponse,
  onBlock: (block: string) => void,
): Promise<void> {
  if (!response.body?.getReader) throw new Error("sse response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? "";
    for (const block of blocks) onBlock(block);
  }
}

function readStartup(
  child: ChildProcessByStdio<null, Readable, Readable>,
  timeoutMs: number,
): Promise<{ url: string | null; password: string | null }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    url: string | null;
    password: string | null;
  }>();
  let buffer = "";
  let listening: string | null = null;
  let password: string | null = null;
  let settled = false;
  const finish = (error?: unknown) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve({ url: listening, password });
  };
  const timer = setTimeout(
    () => finish(new Error(`opencode-server-startup timeout ${timeoutMs}ms`)),
    timeoutMs,
  );
  child.on("exit", (code: number | null, signal: string | null) =>
    finish(new Error(`opencode-server-exit ${code ?? signal ?? ""}`.trim())),
  );
  child.stdout?.setEncoding?.("utf8");
  child.stdout?.on("data", (chunk: unknown) => {
    buffer += String(chunk);
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (!line) continue;
      if (line.startsWith("server listening on "))
        listening = line.slice("server listening on ".length).trim();
      else if (line.startsWith("server password "))
        password = line.slice("server password ".length).trim();
      if (listening && password) finish();
    }
  });
  return promise;
}

interface OpenCodeSessionContext {
  id: string;
  log: Log;
  proc: () => { pid?: number; kill(signal?: NodeJS.Signals | number): unknown } | null;
  exited: () => { code: number | null; signal: string | null } | null;
  generation: () => number;
  open: (opts: {
    sessionId?: string | null;
    resumeSessionId?: string | null;
    key?: unknown;
    title?: string | null;
  }) => Promise<{ sessionId: string; managerId?: string }>;
  sessionEntry: (sessionId: string) => SessionState;
  sessions: Map<string, SessionState>;
  ownedSessions: Set<string>;
  touch: (sessionState: SessionState, opts?: { activity?: boolean }) => void;
  emitFor: (sessionState: SessionState, record: WorkerRecord) => void;
  request: (
    method: string,
    path: string,
    body?: unknown,
    opts?: { timeoutMs?: number },
  ) => Promise<unknown>;
  finishTurn: (sessionState: SessionState, reason: string) => void;
  armIdle: () => void;
  stderrTail: (limit: number) => string;
}

export class OpencodeServerManager {
  readonly id: string;
  readonly kind = "opencode";
  private readonly bin: string;
  private readonly cwd: string | undefined;
  private readonly log: Log;
  private readonly idleMs: number;
  private readonly startupMs: number;
  private readonly spawn: typeof spawnProcess;
  private readonly fetchImpl: OpencodeFetch;
  private readonly serverEnv: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly ownedSessions = new Set<string>();
  private readonly sessions = new Map<string, SessionState>();
  private readonly seenMessages = new Set<string>();
  private proc: ChildProcessByStdio<null, Readable, Readable> | null = null;
  private serverUrl: string | null = null;
  private auth: string | null = null;
  private exitRecord: WorkerExit | null = null;
  private ready: Promise<string> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stderr = "";
  private generation = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private sse: { controller: AbortController } | null = null;
  private sseTimer: ReturnType<typeof setTimeout> | null = null;
  private sseDelay = SSE_BACKOFF_START_MS;
  private readonly sessionContext: OpenCodeSessionContext;

  constructor({
    bin = "opencode",
    cwd,
    env = {},
    log = () => {},
    deps = {},
    idleMs = 3 * 60 * 60 * 1000,
    startupMs = SERVER_STARTUP_MS,
    now = () => Date.now(),
  }: WorkerFactoryOptions = {}) {
    this.bin = bin;
    this.cwd = cwd;
    this.log = log;
    this.idleMs = idleMs;
    this.startupMs = startupMs;
    this.now = now;
    this.spawn = (deps.spawn as typeof spawnProcess | undefined) ?? spawnProcess;
    this.fetchImpl = (deps.fetch as OpencodeFetch | undefined) ?? fetch;
    this.id = `opencode-server-${randomUUID().slice(0, 8)}`;
    this.serverEnv = { ...process.env, ...env };
    for (const name of [
      "AGENT_RELAY_KEY",
      "AGENT_RELAY_CONVERSATION_ID",
      "AGENT_RELAY_LOOP_ROUND_ID",
      "AGENT_RELAY_SELF_CHAIN",
      "AGENT_RELAY_CHANNEL",
      "AGENT_RELAY_THREAD",
    ])
      delete this.serverEnv[name];
    this.sessionContext = {
      id: this.id,
      proc: () => this.proc,
      exited: () => this.exitRecord,
      generation: () => this.generation,
      log: this.log,
      open: (opts) => this.open(opts),
      sessionEntry: (sessionId) => this.sessionEntry(sessionId),
      sessions: this.sessions,
      ownedSessions: this.ownedSessions,
      touch: (sessionState, opts) => this.touch(sessionState, opts),
      emitFor: (sessionState, record) => this.emitFor(sessionState, record),
      request: (method, path, body, opts) => this.request(method, path, body, opts),
      finishTurn: (sessionState, reason) => this.finishTurn(sessionState, reason),
      armIdle: () => this.armIdle(),
      stderrTail: (limit) => this.stderrTail(limit),
    };
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  get url(): string | null {
    return this.serverUrl;
  }

  exited(): WorkerExit | null {
    return this.exitRecord;
  }

  busy(): boolean {
    for (const sessionState of this.sessions.values()) {
      if (sessionState.promptBusy || sessionState.executing || sessionState.wake) return true;
    }
    return false;
  }

  stderrTail(limit: number = 1024): string {
    return this.stderr.slice(-limit);
  }

  newSessionId(): string {
    return `ses_${randomUUID().replaceAll("-", "")}`;
  }

  sessionWorker(
    sessionId: string | null = null,
    key: unknown = null,
    opts: { resumeSessionId?: string | null; title?: string | null } = {},
  ): WorkerHandle {
    return new OpenCodeSessionWorker(this.sessionContext, sessionId, key, opts);
  }

  close(): Promise<void> {
    return this.stopServer("closed");
  }

  private sessionEntry(sessionId: string): SessionState {
    let sessionState = this.sessions.get(sessionId);
    if (!sessionState) {
      sessionState = {
        sessionId,
        key: null,
        openedGeneration: -1,
        promptBusy: false,
        wake: false,
        executing: false,
        aborting: false,
        turn: null,
        listeners: new Set<WorkerListener>(),
        exitListeners: new Set<(exited: WorkerExit) => void>(),
        waiters: new Set<(value?: boolean) => void>(),
        toolNames: new Map<string, string | null>(),
        lastActivityEmittedAt: 0,
      };
      this.sessions.set(sessionId, sessionState);
    }
    return sessionState;
  }

  private touch(
    sessionState: SessionState,
    { activity = false }: { activity?: boolean } = {},
  ): void {
    this.armIdle();
    if (!activity) return;
    const at = this.now();
    if (at - sessionState.lastActivityEmittedAt < ACTIVITY_THROTTLE_MS) return;
    sessionState.lastActivityEmittedAt = at;
    this.emitFor(sessionState, { type: "session_activity" });
  }

  private emitFor(sessionState: SessionState, record: WorkerRecord): void {
    for (const listener of [...sessionState.listeners]) {
      try {
        listener(record);
      } catch (error) {
        this.log("warn", "opencode-server-listener", errorMessage(error));
      }
    }
  }

  private remember(sessionState: SessionState, messageId: unknown): boolean {
    if (!messageId) return true;
    const key = `${sessionState.sessionId}\u0000${String(messageId)}`;
    if (this.seenMessages.has(key)) return false;
    this.seenMessages.add(key);
    if (this.seenMessages.size > SEEN_CAP) {
      const first = this.seenMessages.values().next().value;
      if (typeof first === "string") this.seenMessages.delete(first);
    }
    return true;
  }

  private settleWaiters(sessionState: SessionState): void {
    for (const done of [...sessionState.waiters]) done();
    sessionState.waiters.clear();
  }

  private beginTurn(sessionState: SessionState, emitStart: boolean): void {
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
    this.touch(sessionState);
    if (!sessionState.turn.started) {
      sessionState.turn.started = true;
      if (emitStart) this.emitFor(sessionState, { type: "turn_start" });
    }
  }

  private flushMessages(sessionState: SessionState, turn: TurnState, reason: string): boolean {
    const text = [...turn.texts.values()].join("\n\n");
    turn.texts.clear();
    if (!text) return true;
    if (!this.remember(sessionState, turn.messageId)) return false;
    this.emitFor(sessionState, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text }], stopReason: reason },
    });
    return true;
  }

  private finishTurn(sessionState: SessionState, reason: string): void {
    const turn = sessionState.turn;
    sessionState.turn = null;
    sessionState.executing = false;
    sessionState.promptBusy = false;
    sessionState.aborting = false;
    if (!turn || turn.settled) {
      this.settleWaiters(sessionState);
      this.armIdle();
      return;
    }
    turn.settled = true;
    if (turn.replayed || !this.flushMessages(sessionState, turn, reason)) {
      this.settleWaiters(sessionState);
      this.armIdle();
      return;
    }
    this.emitFor(sessionState, {
      type: "agent_settled",
      stopReason: reason,
      ...(reason === "aborted" ? { aborted: true } : {}),
    });
    this.settleWaiters(sessionState);
    this.armIdle();
  }

  private handleEvent(rawEvent: unknown): void {
    const event = rec(rawEvent);
    const type = String(event.type ?? "");
    const data = rec(event.data);
    if (!event.data || typeof event.data !== "object") return;
    const sessionIdValue = data.sessionID ?? rec(data.session).id ?? null;
    if (!sessionIdValue || !this.ownedSessions.has(String(sessionIdValue))) return;
    const sessionId = String(sessionIdValue);
    const sessionState = this.sessions.get(sessionId);
    if (!sessionState) return;

    if (type === "session.execution.started") {
      sessionState.turn = null;
      sessionState.toolNames.clear();
      this.beginTurn(sessionState, true);
      return;
    }
    if (type === "session.text.ended") {
      this.beginTurn(sessionState, false);
      const text = typeof data.text === "string" ? data.text : "";
      if (text.trim()) {
        const messageId = data.assistantMessageID ? String(data.assistantMessageID) : null;
        const key = messageId
          ? `${messageId}\u0000${String(data.ordinal ?? "")}`
          : `anon\u0000${(sessionState.turn!.seq += 1)}`;
        sessionState.turn!.texts.set(key, text);
        if (messageId) sessionState.turn!.messageId = messageId;
      }
      this.touch(sessionState, { activity: true });
      return;
    }
    if (type === "session.step.ended") {
      const turn = sessionState.turn;
      if (
        turn &&
        !turn.settled &&
        !this.flushMessages(sessionState, turn, stepStopReason(data.finish))
      )
        turn.replayed = true;
      this.touch(sessionState, { activity: true });
      return;
    }
    if (type === "session.execution.succeeded") {
      this.finishTurn(sessionState, "stop");
      return;
    }
    if (type === "session.execution.failed") {
      this.finishTurn(sessionState, "error");
      return;
    }
    if (type === "session.execution.interrupted") {
      this.finishTurn(sessionState, "aborted");
      return;
    }
    if (type === "session.idle") {
      this.finishTurn(sessionState, sessionState.aborting ? "aborted" : "stop");
      return;
    }
    if (type === "session.tool.input.started") {
      if (data.id)
        sessionState.toolNames.set(String(data.id), data.name == null ? null : String(data.name));
      this.touch(sessionState, { activity: true });
      return;
    }
    if (type === "session.tool.called") {
      this.touch(sessionState, { activity: true });
      const toolCallId = data.id ?? null;
      this.emitFor(sessionState, {
        type: "tool_execution_start",
        toolName:
          data.name ?? (toolCallId ? sessionState.toolNames.get(String(toolCallId)) : null) ?? null,
        toolCallId,
        args: data.input,
      });
      return;
    }
    if (type === "session.tool.success" || type === "session.tool.failed") {
      this.touch(sessionState, { activity: true });
      const toolCallId = data.id ?? null;
      this.emitFor(sessionState, {
        type: "tool_execution_end",
        toolName:
          data.name ?? (toolCallId ? sessionState.toolNames.get(String(toolCallId)) : null) ?? null,
        toolCallId,
        isError: type === "session.tool.failed",
      });
      if (toolCallId) sessionState.toolNames.delete(String(toolCallId));
      return;
    }
    if (Object.hasOwn(ACTIVITY_TYPES, type)) this.touch(sessionState, { activity: true });
  }

  private handleSseBlock(block: string): void {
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
      this.log("warn", "opencode-server-frame", errorMessage(error));
      return;
    }
    this.handleEvent(event);
  }

  private armIdle(): void {
    if (!Number.isFinite(this.idleMs) || this.idleMs <= 0) return;
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.busy()) {
        this.armIdle();
        return;
      }
      void this.stopServer("idle").catch((error) =>
        this.log("warn", "opencode-server-idle", errorMessage(error)),
      );
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    clearTimeout(this.idleTimer ?? undefined);
    this.idleTimer = null;
  }

  private async openSse(): Promise<void> {
    if (!this.serverUrl || !this.auth) throw new Error("opencode-server-not-ready");
    const controller = new AbortController();
    const response = await this.fetchImpl(`${this.serverUrl}/api/event`, {
      headers: { authorization: this.auth },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`opencode-server-sse ${response.status}`);
    if (!response.body?.getReader) throw new Error("opencode-server-sse no-body");
    this.sse = { controller };
    this.sseDelay = SSE_BACKOFF_START_MS;
    void pumpSse(response, (block) => this.handleSseBlock(block))
      .then(() => {
        if (!controller.signal.aborted) this.scheduleReconnect();
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        this.log("warn", "opencode-server-sse", errorMessage(error));
        this.scheduleReconnect();
      })
      .finally(() => {
        if (this.sse?.controller === controller) this.sse = null;
      });
  }

  private scheduleReconnect(): void {
    if (this.sseTimer || this.stopPromise || !this.proc || this.exitRecord) return;
    const delay = this.sseDelay;
    this.sseDelay = Math.min(this.sseDelay * 2, SSE_BACKOFF_MAX_MS);
    this.sseTimer = setTimeout(() => {
      this.sseTimer = null;
      if (this.stopPromise || !this.proc || this.exitRecord) return;
      this.openSse().catch((error) => {
        this.log("warn", "opencode-server-reconnect", errorMessage(error));
        this.scheduleReconnect();
      });
    }, delay);
    this.sseTimer.unref?.();
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    { timeoutMs = 30_000 }: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    if (!this.serverUrl || !this.auth) throw new Error("opencode-server-not-ready");
    const controller = new AbortController();
    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : undefined;
    try {
      const response = await this.fetchImpl(`${this.serverUrl}${path}`, {
        method,
        headers: {
          authorization: this.auth,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        const hint = response.status === 401 ? " auth" : "";
        throw new Error(
          `opencode-server-${response.status}${hint} ${method} ${path} ${text.slice(0, 200)}`.trim(),
        );
      }
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private markExited(record: WorkerExit): void {
    if (this.exitRecord) return;
    this.exitRecord = record;
    this.clearIdle();
    for (const sessionState of this.sessions.values()) {
      sessionState.promptBusy = false;
      sessionState.executing = false;
      sessionState.turn = null;
      this.settleWaiters(sessionState);
      for (const listener of [...sessionState.exitListeners]) {
        try {
          listener(record);
        } catch (error) {
          this.log("warn", "opencode-server-exit-listener", errorMessage(error));
        }
      }
    }
    this.sessions.clear();
    this.ownedSessions.clear();
  }

  private attachProcess(child: ChildProcessByStdio<null, Readable, Readable>): void {
    this.proc = child;
    this.generation += 1;
    this.exitRecord = null;
    this.stderr = "";
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk: unknown) => {
      this.stderr = `${this.stderr}${String(chunk)}`.slice(-STDERR_CAP);
    });
    child.on("error", (error: unknown) =>
      this.log(
        "warn",
        "opencode-server-spawn",
        String(error instanceof Error ? error.message : error),
      ),
    );
    child.on("exit", (code: number | null, signal: string | null) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.serverUrl = null;
      this.auth = null;
      this.ready = null;
      clearTimeout(this.sseTimer ?? undefined);
      this.sseTimer = null;
      const active = this.sse;
      this.sse = null;
      active?.controller?.abort();
      this.markExited({ code, signal });
    });
  }

  private async start(): Promise<string> {
    const child = this.spawn(this.bin, ["serve", "--hostname=127.0.0.1", "--port=0"], {
      cwd: this.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: this.serverEnv,
    }) as ChildProcessByStdio<null, Readable, Readable>;
    this.attachProcess(child);
    let startup: { url: string | null; password: string | null };
    try {
      startup = await readStartup(child, this.startupMs);
    } catch (error) {
      try {
        child.kill("SIGKILL");
      } catch {}
      this.proc = null;
      this.markExited({ code: null, signal: "startup" });
      throw error;
    }
    this.serverUrl = startup.url;
    this.auth = `Basic ${Buffer.from(`opencode:${startup.password}`).toString("base64")}`;
    try {
      await this.request("GET", "/api/info", undefined, { timeoutMs: this.startupMs });
      await this.openSse();
    } catch (error) {
      this.serverUrl = null;
      this.auth = null;
      try {
        child.kill("SIGTERM");
      } catch {}
      this.proc = null;
      this.markExited({ code: null, signal: "auth" });
      throw error;
    }
    this.log(
      "info",
      "opencode-server",
      `spawned ${this.bin} pid=${child.pid ?? "?"} url=${this.serverUrl}`,
    );
    this.armIdle();
    return this.serverUrl as string;
  }

  private ensureReady(): Promise<string> {
    if (this.ready) return this.ready;
    if (this.stopPromise) return this.stopPromise.then(() => this.ensureReady());
    const current = this.start();
    this.ready = current;
    current.catch(() => {
      if (this.ready === current) this.ready = null;
    });
    return current;
  }

  private stopServer(reason: string = "closed"): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      clearTimeout(this.sseTimer ?? undefined);
      this.sseTimer = null;
      const active = this.sse;
      this.sse = null;
      active?.controller?.abort();
      const child = this.proc;
      this.proc = null;
      this.serverUrl = null;
      this.auth = null;
      this.ready = null;
      if (child) {
        let exitedChild = false;
        const { promise: done, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(() => resolve(), STOP_GRACE_MS);
        child.once("exit", () => {
          exitedChild = true;
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill("SIGTERM");
        } catch {}
        await done;
        if (!exitedChild) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }
      this.markExited({ code: null, signal: reason });
    })().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  async open({
    sessionId = null,
    resumeSessionId = null,
    key = null,
    title = null,
  }: {
    sessionId?: string | null;
    resumeSessionId?: string | null;
    key?: unknown;
    title?: string | null;
  } = {}): Promise<{ sessionId: string; managerId: string }> {
    await this.ensureReady();
    if (!sessionId) {
      const created = await this.request("POST", "/api/session", {
        ...(title ? { title } : {}),
      });
      const createdRecord =
        created && typeof created === "object" ? (created as Record<string, unknown>) : {};
      const data =
        createdRecord.data && typeof createdRecord.data === "object"
          ? (createdRecord.data as Record<string, unknown>)
          : {};
      const idValue = data.id ?? null;
      if (!idValue) throw new Error("opencode-server create returned no session id");
      const id = String(idValue);
      const sessionState = this.sessionEntry(id);
      if (key) sessionState.key = key;
      sessionState.openedGeneration = this.generation;
      this.ownedSessions.add(id);
      this.log("info", "opencode-session", `key=${key ?? "-"} session=${id} resumed=false`);
      return { sessionId: id, managerId: id };
    }
    const sessionState = this.sessionEntry(sessionId);
    if (key) sessionState.key = key;
    if (sessionState.openedGeneration !== this.generation) {
      const created = await this.request("POST", "/api/session", {
        id: sessionId,
        ...(title ? { title } : {}),
      });
      const createdRecord =
        created && typeof created === "object" ? (created as Record<string, unknown>) : {};
      const data =
        createdRecord.data && typeof createdRecord.data === "object"
          ? (createdRecord.data as Record<string, unknown>)
          : {};
      const createdId = data.id == null ? sessionId : String(data.id);
      if (createdId !== sessionId)
        throw new Error(`opencode-server session id mismatch ${createdId}`);
      sessionState.openedGeneration = this.generation;
      this.ownedSessions.add(sessionId);
      this.log(
        "info",
        "opencode-session",
        `key=${key ?? "-"} session=${sessionId} resumed=${Boolean(resumeSessionId)}`,
      );
    }
    return { sessionId, managerId: this.id };
  }
}

export class OpenCodeSessionWorker implements WorkerHandle {
  [key: string]: unknown;
  readonly mode = "http";
  readonly kind = "opencode";
  readonly steerMode = "native";
  readonly poolId: string;
  readonly session: unknown;
  private readonly ctx: OpenCodeSessionContext;
  private resolvedId: string | null;
  private readonly key: unknown;
  private readonly resumeSessionId: string | null;
  private readonly title: string | null;
  private openedGeneration = -1;
  private opening: Promise<{ sessionId: string; managerId?: string }> | null = null;
  private readonly earlyListeners = new Set<WorkerListener>();
  private readonly earlyExitListeners = new Set<(exited: WorkerExit) => void>();

  constructor(
    ctx: OpenCodeSessionContext,
    sessionId: string | null = null,
    key: unknown = null,
    {
      resumeSessionId = null,
      title = null,
    }: { resumeSessionId?: string | null; title?: string | null } = {},
  ) {
    this.ctx = ctx;
    this.resolvedId = sessionId;
    this.key = key;
    this.resumeSessionId = resumeSessionId;
    this.title = title;
    this.poolId = ctx.id;
    this.session = key;
    if (this.resolvedId) {
      const held = this.ctx.sessionEntry(this.resolvedId);
      if (this.key) held.key = this.key;
    }
  }

  get pid() {
    return this.ctx.proc()?.pid ?? null;
  }

  get acpSessionId() {
    return this.resolvedId;
  }

  exited(): boolean {
    return (
      Boolean(this.ctx.exited()) ||
      (this.openedGeneration >= 0 && this.openedGeneration !== this.ctx.generation())
    );
  }

  kill(signal: string): void {
    try {
      this.ctx.proc()?.kill(signal as NodeJS.Signals);
    } catch {}
  }

  stderrTail(limit: number = 1024): string {
    return this.ctx.stderrTail(limit);
  }

  async command(): Promise<{ sessionId: string | null }> {
    await this.readyFor();
    return { sessionId: this.resolvedId };
  }

  onEvent(listener: WorkerListener): () => boolean {
    if (this.resolvedId && this.openedGeneration >= 0) {
      const sessionState = this.live();
      sessionState.listeners.add(listener);
      return () => sessionState.listeners.delete(listener);
    }
    this.earlyListeners.add(listener);
    return () => this.earlyListeners.delete(listener);
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    if (this.resolvedId && this.openedGeneration >= 0) {
      const sessionState = this.live();
      sessionState.exitListeners.add(listener);
      return () => sessionState.exitListeners.delete(listener);
    }
    this.earlyExitListeners.add(listener);
    return () => this.earlyExitListeners.delete(listener);
  }

  async state(): Promise<WorkerStateSnapshot> {
    await this.readyFor();
    const sessionState = this.live();
    return {
      sessionId: sessionState.sessionId,
      isStreaming: Boolean(sessionState.promptBusy || sessionState.executing),
      messageCount: 0,
      pendingMessageCount: 0,
    };
  }

  async prompt({ text, images }: WorkerPromptInput): Promise<string> {
    await this.readyFor();
    const sessionState = this.live();
    sessionState.promptBusy = true;
    sessionState.aborting = false;
    sessionState.turn = null;
    this.ctx.touch(sessionState);
    this.ctx.emitFor(sessionState, { type: "turn_waiting" });
    const body: Record<string, unknown> = { text: String(text ?? "") };
    const files = filesOf(images);
    if (files.length) body.files = files;
    try {
      await this.ctx.request("POST", `/api/session/${sessionState.sessionId}/prompt`, body);
    } catch (error) {
      sessionState.promptBusy = false;
      sessionState.executing = false;
      throw error;
    }
    return "started";
  }

  async steer({ text, images }: WorkerPromptInput): Promise<string | null> {
    await this.readyFor();
    const sessionState = this.live();
    const body: Record<string, unknown> = { text: String(text ?? "") };
    const files = filesOf(images);
    if (files.length) body.files = files;
    if (!sessionState.promptBusy && !sessionState.executing) {
      await this.ctx.request("POST", `/api/session/${sessionState.sessionId}/prompt`, body);
      return "started";
    }
    try {
      await this.ctx.request("POST", `/api/session/${sessionState.sessionId}/prompt`, {
        ...body,
        delivery: "steer",
      });
      return "steered";
    } catch (error) {
      this.ctx.log("warn", "opencode-steer", errorMessage(error));
      return null;
    }
  }

  async abort(): Promise<{ ok: boolean }> {
    try {
      await this.readyFor();
    } catch {
      return { ok: true };
    }
    const sessionState = this.live();
    sessionState.aborting = true;
    try {
      await this.ctx.request(
        "POST",
        `/api/session/${sessionState.sessionId}/interrupt`,
        undefined,
        { timeoutMs: 15_000 },
      );
    } catch (error) {
      this.ctx.log("warn", "opencode-abort", errorMessage(error));
    }
    const settled = await this.waitSettled(ABORT_SETTLE_MS);
    if (!settled) this.ctx.finishTurn(sessionState, "aborted");
    return { ok: true };
  }

  waitSettled(timeoutMs: number = 30_000): Promise<boolean> {
    const current = this.resolvedId ? this.ctx.sessions.get(this.resolvedId) : null;
    if (!current || (!current.promptBusy && !current.executing)) {
      return Promise.resolve(true);
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    let done = false;
    const finish = (value: boolean = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      current.waiters.delete(finish);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    timer.unref?.();
    current.waiters.add(finish);
    return promise;
  }

  hasOtherRunning(): boolean {
    const sessionState = this.resolvedId ? this.ctx.sessions.get(this.resolvedId) : null;
    return [...this.ctx.sessions.values()].some(
      (other) => other !== sessionState && (other.promptBusy || other.executing || other.wake),
    );
  }

  setWakeBusy(busyValue: unknown): void {
    if (!this.resolvedId) return;
    const sessionState = this.live();
    sessionState.wake = Boolean(busyValue);
    if (sessionState.wake) this.ctx.touch(sessionState);
    else this.ctx.armIdle();
  }

  async close(): Promise<void> {
    if (!this.resolvedId) {
      this.earlyListeners.clear();
      this.earlyExitListeners.clear();
      this.ctx.armIdle();
      return;
    }
    const sessionState = this.live();
    sessionState.listeners.clear();
    sessionState.exitListeners.clear();
    sessionState.wake = false;
    if (!sessionState.promptBusy && !sessionState.executing) {
      this.ctx.sessions.delete(sessionState.sessionId);
      this.ctx.ownedSessions.delete(sessionState.sessionId);
    }
    this.ctx.armIdle();
  }

  private readyFor(): Promise<{ sessionId: string; managerId?: string }> {
    if (!this.opening) {
      this.opening = this.ctx
        .open({
          sessionId: this.resolvedId,
          resumeSessionId: this.resumeSessionId,
          key: this.key,
          title: this.title ?? (typeof this.key === "string" ? this.key : null),
        })
        .then((result) => {
          this.resolvedId = result.sessionId;
          const sessionState = this.ctx.sessionEntry(this.resolvedId);
          if (this.key) sessionState.key = this.key;
          for (const listener of this.earlyListeners) sessionState.listeners.add(listener);
          for (const listener of this.earlyExitListeners) {
            sessionState.exitListeners.add(listener);
          }
          this.earlyListeners.clear();
          this.earlyExitListeners.clear();
          this.openedGeneration = this.ctx.generation();
          return result;
        });
    }
    return this.opening;
  }

  private live(): SessionState {
    if (!this.resolvedId) throw new Error("opencode session not opened");
    return this.ctx.sessionEntry(this.resolvedId);
  }
}

const managers = new Map<string, OpencodeServerManager>();

function managerKey({
  bin,
  cwd,
  env = {},
}: {
  bin: string;
  cwd?: string;
  env?: Record<string, string>;
}): string {
  return [bin, cwd ?? "", env.AGENT_RELAY_BOT ?? ""].join("\u0000");
}

function getOpencodeServerManager(opts: WorkerFactoryOptions = {}): OpencodeServerManager {
  const key = managerKey({ bin: opts.bin ?? "opencode", cwd: opts.cwd, env: opts.env });
  let manager = managers.get(key);
  if (!manager) {
    manager = new OpencodeServerManager(opts);
    managers.set(key, manager);
  }
  return manager;
}

export async function resetOpencodeServerManagers() {
  const live = [...managers.values()];
  managers.clear();
  await Promise.all(live.map((manager) => manager.close().catch(() => {})));
}

export function createOpencodeServerWorker({
  bin = "opencode",
  session,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  resumeSessionId = null,
  idleMs,
}: WorkerFactoryOptions = {}) {
  const manager = getOpencodeServerManager({ bin, cwd, env, log, deps, idleMs });
  const sessionId = session == null ? null : String(session);
  return manager.sessionWorker(resumeSessionId, sessionId, { resumeSessionId, title: sessionId });
}
