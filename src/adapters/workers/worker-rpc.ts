import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Log } from "../../application/contracts/config.ts";
import { INTERACTION_REQUEST } from "../../application/contracts/workers.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type {
  TimerHandle,
  WorkerExit,
  WorkerFactoryOptions,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener, WorkerRecord } from "./types.ts";

export const HANDSHAKE_MS = 10_000;
export const STDERR_CAP = 8 * 1024;
const DIALOG_METHODS: Record<string, true> = {
  select: true,
  confirm: true,
  input: true,
  editor: true,
};

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: TimerHandle;
}

export type RpcWorkerOptions = Omit<WorkerFactoryOptions, "args" | "resumeSessionId"> & {
  bin: string;
  args: string[];
};

export class RpcWorker implements WorkerHandle {
  [key: string]: unknown;
  readonly mode = "rpc";
  readonly steerMode = "native";
  readonly pid: number | null;
  readonly session: unknown;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly log: Log;
  private readonly handshakeMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<WorkerListener>();
  private readonly exitListeners = new Set<(exited: WorkerExit) => void>();
  private buffer = "";
  private stderr = "";
  private seq = 0;
  private exitRecord: WorkerExit | null = null;

  constructor({
    bin,
    session,
    cwd,
    env = {},
    log = () => {},
    deps = {},
    handshakeMs = HANDSHAKE_MS,
    args,
  }: RpcWorkerOptions) {
    if (!bin) throw new Error("rpc worker requires bin");
    this.log = log;
    this.handshakeMs = handshakeMs;
    this.session = session;
    const spawn = (deps.spawn as typeof spawnProcess | undefined) ?? spawnProcess;
    this.child = spawn(bin, args, {
      cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    }) as ChildProcessWithoutNullStreams;
    this.pid = this.child.pid ?? null;
    this.attachProcess();
  }

  private attachProcess(): void {
    this.child.stdout?.setEncoding?.("utf8");
    this.child.stdout?.on("data", (chunk: unknown) => {
      this.buffer += String(chunk);
      let index = this.buffer.indexOf("\n");
      while (index >= 0) {
        this.handleLine(this.buffer.slice(0, index));
        this.buffer = this.buffer.slice(index + 1);
        index = this.buffer.indexOf("\n");
      }
    });
    this.child.stderr?.setEncoding?.("utf8");
    this.child.stderr?.on("data", (chunk: unknown) => {
      this.stderr = `${this.stderr}${String(chunk)}`.slice(-STDERR_CAP);
    });
    this.child.stdin?.on?.("error", (error: unknown) =>
      this.log("warn", "rpc-stdin", String(error instanceof Error ? error.message : error)),
    );
    this.child.on("error", (error: unknown) =>
      this.log("warn", "rpc-spawn", String(error instanceof Error ? error.message : error)),
    );
    this.child.on("exit", (code: number | null, signal: string | null) => {
      const exited: WorkerExit = { code, signal };
      this.exitRecord = exited;
      for (const [, waiting] of this.pending) {
        clearTimeout(waiting.timer);
        waiting.reject(new Error(`rpc-exit ${code ?? signal ?? ""}`.trim()));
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
        this.log("warn", "rpc-listener", errorMessage(error));
      }
    }
  }

  private handleRecord(record: WorkerRecord): void {
    const method = String(record.method ?? "");
    if (record.type === "extension_ui_request") {
      if (Object.hasOwn(DIALOG_METHODS, method)) {
        this.emit({
          type: INTERACTION_REQUEST,
          kind: method,
          requestId: String(record.id),
          method,
          title: typeof record.title === "string" ? record.title : null,
          optionCount: Array.isArray(record.options) ? record.options.length : null,
          declinedWith: "cancelled",
        });
        this.write({ type: "extension_ui_response", id: record.id, cancelled: true });
      }
      return;
    }
    if (record.type === "response") {
      const id = String(record.id ?? "");
      const waiting = this.pending.get(id);
      if (!waiting) return;
      this.pending.delete(id);
      clearTimeout(waiting.timer);
      if (record.success === false) waiting.reject(new Error(String(record.error ?? "rpc-failed")));
      else waiting.resolve(record.data ?? null);
      return;
    }
    this.emit(record);
  }

  private handleLine(line: string): void {
    const text = line.replace(/\r$/, "");
    if (!text) return;
    let record: unknown;
    try {
      record = JSON.parse(text);
    } catch (error) {
      this.log("warn", "rpc-frame", errorMessage(error));
      return;
    }
    if (record && typeof record === "object") this.handleRecord(record as WorkerRecord);
  }

  command(
    type: string,
    payload: Record<string, unknown> = {},
    opts: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    if (this.exitRecord)
      return Promise.reject(
        new Error(`rpc-exit ${this.exitRecord.code ?? this.exitRecord.signal ?? ""}`.trim()),
      );
    const id = `req-${(this.seq += 1)}`;
    const timeoutMs = opts.timeoutMs === undefined ? this.handshakeMs : opts.timeoutMs;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`rpc-timeout ${type}`));
    }, timeoutMs);
    this.pending.set(id, { resolve, reject, timer });
    if (!this.write({ id, type, ...payload })) {
      clearTimeout(timer);
      this.pending.delete(id);
      reject(new Error("rpc-stdin-closed"));
    }
    return promise;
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

  onEvent(listener: WorkerListener): () => boolean {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  async state(options?: unknown): Promise<WorkerStateSnapshot | null> {
    const value = await this.command(
      "get_state",
      {},
      options && typeof options === "object" ? (options as { timeoutMs?: number }) : {},
    );
    return value && typeof value === "object" ? (value as WorkerStateSnapshot) : null;
  }

  async prompt({ text, images }: WorkerPromptInput): Promise<string> {
    const data = await this.command("prompt", {
      message: text,
      ...(images?.length ? { images } : {}),
    });
    const record = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    return record.disposition == null ? "started" : String(record.disposition);
  }

  async steer({ text, images }: WorkerPromptInput): Promise<string> {
    const data = await this.command("steer", {
      message: text,
      ...(images?.length ? { images } : {}),
    });
    const record = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    return record.disposition == null ? "queued" : String(record.disposition);
  }

  abort(): Promise<unknown> {
    return this.command("abort");
  }

  async close(): Promise<void> {
    if (this.exitRecord) return;
    const timeout = Promise.withResolvers<void>();
    setTimeout(() => timeout.resolve(), 2_000);
    await Promise.race([this.command("abort").catch(() => {}), timeout.promise]);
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

export function createRpcWorker(options: RpcWorkerOptions): RpcWorker {
  return new RpcWorker(options);
}
