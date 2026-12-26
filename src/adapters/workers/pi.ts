import { createRpcWorker, HANDSHAKE_MS, type RpcWorker } from "./worker-rpc.ts";
import type {
  WorkerExit,
  WorkerFactoryOptions,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener } from "./types.ts";

export class PiWorker implements WorkerHandle {
  [key: string]: unknown;
  readonly mode = "rpc";
  readonly steerMode = "native";
  readonly pid: number | null;
  readonly session: unknown;
  private readonly worker: RpcWorker;

  constructor({
    bin = "pi",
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
    return this.worker.onEvent(listener);
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    return this.worker.onExit(listener);
  }

  state(options?: unknown): Promise<WorkerStateSnapshot | null> {
    return this.worker.state(options);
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

export function createPiWorker(options: WorkerFactoryOptions = {}): PiWorker {
  return new PiWorker(options);
}
