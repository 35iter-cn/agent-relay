import { createPiWorker } from "./pi.ts";
import { expandAttachments } from "../../infra/shared/attachments.ts";
import { createGrokWorker } from "./grok.ts";
import { createOmpWorker } from "./omp.ts";
import { createClaudeWorker } from "./claude.ts";
import { createOpencodeServerWorker } from "./opencode-server.ts";
import { createGrokPool } from "./acp-pool.ts";

export { expandAttachments, createGrokPool };

/** Factory for a worker kind. Tests may pass deps.workerFactory to bypass. */
export function createWorkerFactory({ kind = "pi" }: { kind?: string } = {}) {
  if (kind === "pi" || kind === undefined || kind === null) {
    return (opts: any) => createPiWorker(opts);
  }
  if (kind === "grok") {
    return (opts: any) => createGrokWorker(opts);
  }
  if (kind === "omp") {
    return (opts: any) => createOmpWorker(opts);
  }
  if (kind === "opencode") {
    return (opts: any) => createOpencodeServerWorker(opts);
  }
  if (kind === "claude") {
    return (opts: any) => createClaudeWorker(opts);
  }
  throw new Error(`worker kind not registered: ${kind}`);
}

/** ACP pool factory; only grok still pools. */
export function createPoolFactory({ kind }: { kind?: string } = {}) {
  if (kind === "grok") return (opts: any) => createGrokPool(opts);
  throw new Error(`pool kind not registered: ${kind}`);
}

export function isPoolableKind(kind: unknown): boolean {
  return kind === "grok";
}

export function workerKindFromBin(bin: unknown): string {
  const name = String(bin ?? "").split(/[/\\]/).pop() ?? "";
  if (name === "opencode" || name.startsWith("opencode")) return "opencode";
  if (name === "omp" || name.startsWith("omp")) return "omp";
  if (name === "grok" || name.startsWith("grok")) return "grok";
  if (name === "claude" || name.startsWith("claude")) return "claude";
  return "pi";
}
