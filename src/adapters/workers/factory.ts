import { PiWorker } from "./pi.ts";
import { createGrokPooledWorker } from "./grok.ts";
import { createOmpPooledWorker } from "./omp-pool.ts";
import { createCodexPooledWorker } from "./codex.ts";
import { createClaudePooledWorker } from "./claude.ts";
import { createOpencodeServerWorker } from "./opencode.ts";
import { usableWorkdir } from "./workdir.ts";
import type { WorkerFactory, WorkerFactoryOptions } from "../../application/contracts/runtime.ts";

/** Factory for a worker kind. Tests may pass deps.workerFactory to bypass. */
export function createWorkerFactory({ kind = "pi" }: { kind?: string } = {}): WorkerFactory {
  const create = factoryFor(kind);
  return (opts: WorkerFactoryOptions) => create({ ...opts, cwd: usableWorkdir(opts.cwd) });
}

function factoryFor(kind: string): WorkerFactory {
  if (kind === "pi" || kind === undefined || kind === null) {
    return (opts: WorkerFactoryOptions) => new PiWorker({ ...opts, bin: opts.bin ?? "pi" });
  }
  if (kind === "grok") {
    return (opts: WorkerFactoryOptions) =>
      createGrokPooledWorker({ ...opts, bin: opts.bin ?? "grok" });
  }
  if (kind === "omp") {
    return (opts: WorkerFactoryOptions) =>
      createOmpPooledWorker({ ...opts, bin: opts.bin ?? "omp" });
  }
  if (kind === "codex") {
    return (opts: WorkerFactoryOptions) =>
      createCodexPooledWorker({ ...opts, bin: opts.bin ?? "codex-acp" });
  }
  if (kind === "opencode") {
    return (opts: WorkerFactoryOptions) =>
      createOpencodeServerWorker({ ...opts, bin: opts.bin ?? "opencode" });
  }
  if (kind === "claude") {
    return (opts: WorkerFactoryOptions) =>
      createClaudePooledWorker({ ...opts, bin: opts.bin ?? "claude-agent-acp" });
  }
  throw new Error(`worker kind not registered: ${kind}`);
}
