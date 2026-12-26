import { createRpcWorker, HANDSHAKE_MS, type RpcWorker } from "./worker-rpc.ts";
import type {
  WorkerExit,
  WorkerFactoryOptions,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener, WorkerRecord } from "./types.ts";

/**
 * OMP RPC worker: Pi-shaped RPC.
 * Continuity is `--session-id` when the DB already has one; otherwise omp creates
 * a session and reports `sessionId` via get_state for the kernel to persist.
 */
export class OmpWorker implements WorkerHandle {
  [key: string]: unknown;
  readonly mode = "rpc";
  readonly steerMode = "native";
  readonly kind = "omp";
  readonly pid: number | null;
  readonly session: unknown;
  private readonly worker: RpcWorker;
  private sessionFile: string | null = null;
  private readonly ready: Promise<WorkerStateSnapshot | null>;

  constructor({
    bin = "omp",
    session,
    cwd,
    env = {},
    log = () => {},
    deps = {},
    handshakeMs = HANDSHAKE_MS,
    args = null,
    resumeSessionId = null,
  }: WorkerFactoryOptions = {}) {
    const launchArgs = args ?? [
      "--mode",
      "rpc",
      "--auto-approve",
      ...(resumeSessionId ? ["--session-id", String(resumeSessionId)] : []),
    ];
    this.worker = createRpcWorker({
      bin,
      session,
      cwd,
      env,
      log,
      deps,
      handshakeMs,
      args: launchArgs,
    });
    this.pid = this.worker.pid ?? null;
    this.session = session;
    this.ready = this.worker.state().then((state) => {
      this.sessionFile = state?.sessionFile ?? null;
      return state;
    });
  }

  exited(): unknown {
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

  command(
    type: string,
    payload: Record<string, unknown> = {},
    opts?: { timeoutMs?: number },
  ): Promise<unknown> {
    return this.worker.command(type, payload, opts);
  }

  onEvent(listener: WorkerListener): () => boolean {
    return this.worker.onEvent((record: WorkerRecord) => {
      if (record.type === "session_settled") {
        listener({
          type: "agent_settled",
          aborted: Boolean(record.aborted),
          stopReason: record.stopReason ?? "stop",
        });
        return;
      }
      listener(record);
    });
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    return this.worker.onExit(listener);
  }

  async state(): Promise<WorkerStateSnapshot | null> {
    await this.ready;
    const live = await this.worker.state();
    return { ...live, sessionFile: live?.sessionFile ?? this.sessionFile };
  }

  async prompt(opts: WorkerPromptInput): Promise<string> {
    await this.ready;
    return this.worker.prompt(opts);
  }

  async steer(opts: WorkerPromptInput): Promise<string | null> {
    await this.ready;
    return this.worker.steer(opts);
  }

  async abort(): Promise<unknown> {
    await this.ready;
    return this.worker.abort();
  }

  close(): Promise<unknown> {
    return this.worker.close();
  }
}

export function createOmpWorker(options: WorkerFactoryOptions = {}): OmpWorker {
  return new OmpWorker(options);
}
