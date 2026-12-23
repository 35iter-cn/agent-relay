import { createPiWorker, expandAttachments } from "./pi.mjs";
import { createGrokWorker } from "./grok.mjs";
import { createOmpWorker } from "./omp.mjs";
import { createClaudeWorker } from "./claude.mjs";
import { createOpencodeServerWorker } from "./opencode-server.mjs";
import { createGrokPool } from "./acp-pool.mjs";

export { expandAttachments, createGrokPool };

/** Factory for a worker kind. Tests may pass deps.workerFactory to bypass. */
export function createWorkerFactory({ kind = "pi" } = {}) {
  if (kind === "pi" || kind === undefined || kind === null) {
    return (opts) => createPiWorker(opts);
  }
  if (kind === "grok") {
    return (opts) => createGrokWorker(opts);
  }
  if (kind === "omp") {
    return (opts) => createOmpWorker(opts);
  }
  if (kind === "opencode") {
    return (opts) => createOpencodeServerWorker(opts);
  }
  if (kind === "claude") {
    return (opts) => createClaudeWorker(opts);
  }
  throw new Error(`worker kind not registered: ${kind}`);
}

/** ACP pool factory; only grok still pools. */
export function createPoolFactory({ kind } = {}) {
  if (kind === "grok") return (opts) => createGrokPool(opts);
  throw new Error(`pool kind not registered: ${kind}`);
}

export function isPoolableKind(kind) {
  return kind === "grok";
}

export function workerKindFromBin(bin) {
  const name = String(bin ?? "").split(/[/\\]/).pop() ?? "";
  if (name === "opencode" || name.startsWith("opencode")) return "opencode";
  if (name === "omp" || name.startsWith("omp")) return "omp";
  if (name === "grok" || name.startsWith("grok")) return "grok";
  if (name === "claude" || name.startsWith("claude")) return "claude";
  return "pi";
}
