import { createRpcWorker as createPiWorker } from "./worker-rpc.ts";
import { createGrokWorker } from "./grok.ts";
import { createOmpWorker } from "./omp.ts";
import { createClaudeWorker } from "./claude.ts";
import { createOpencodeServerWorker } from "./opencode-worker.ts";
import { createGrokPool } from "./grok-pool.ts";
import type {
  PoolFactory,
  WorkerFactory,
  WorkerFactoryOptions,
} from "../../application/contracts/runtime.ts";

/** Factory for a worker kind. Tests may pass deps.workerFactory to bypass. */
export function createWorkerFactory({ kind = "pi" }: { kind?: string } = {}): WorkerFactory {
  if (kind === "pi" || kind === undefined || kind === null) {
    return (opts: WorkerFactoryOptions) => createPiWorker({ ...opts, bin: opts.bin ?? "pi" });
  }
  if (kind === "grok") {
    return (opts: WorkerFactoryOptions) => createGrokWorker({ ...opts, bin: opts.bin ?? "grok" });
  }
  if (kind === "omp") {
    return (opts: WorkerFactoryOptions) => createOmpWorker({ ...opts, bin: opts.bin ?? "omp" });
  }
  if (kind === "opencode") {
    return (opts: WorkerFactoryOptions) =>
      createOpencodeServerWorker({ ...opts, bin: opts.bin ?? "opencode" });
  }
  if (kind === "claude") {
    return (opts: WorkerFactoryOptions) =>
      createClaudeWorker({ ...opts, bin: opts.bin ?? "claude-agent-acp" });
  }
  throw new Error(`worker kind not registered: ${kind}`);
}

/** ACP pool factory; only grok still pools. */
export function createPoolFactory({ kind }: { kind?: string } = {}): PoolFactory {
  if (kind === "grok")
    return (opts: WorkerFactoryOptions) => createGrokPool({ ...opts, bin: opts.bin ?? "grok" });
  throw new Error(`pool kind not registered: ${kind}`);
}
