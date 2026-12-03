import { createPiWorker, expandAttachments } from "./pi.mjs";
import { createGrokWorker } from "./grok.mjs";
import { createOmpWorker } from "./omp.mjs";
import { createOpencodeWorker } from "./opencode.mjs";
import { createGrokPool, createOpencodePool } from "./acp-pool.mjs";

export { expandAttachments, createGrokPool, createOpencodePool };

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
    return (opts) => createOpencodeWorker(opts);
  }
  throw new Error(`worker kind not registered: ${kind}`);
}

/** ACP pool factory for grok / opencode when relay.pool.enabled. */
export function createPoolFactory({ kind } = {}) {
  if (kind === "grok") return (opts) => createGrokPool(opts);
  if (kind === "opencode") return (opts) => createOpencodePool(opts);
  throw new Error(`pool kind not registered: ${kind}`);
}

export function isPoolableKind(kind) {
  return kind === "grok" || kind === "opencode";
}

export function workerKindFromBin(bin) {
  const name = String(bin ?? "").split(/[/\\]/).pop() ?? "";
  if (name === "opencode" || name.startsWith("opencode")) return "opencode";
  if (name === "omp" || name.startsWith("omp")) return "omp";
  if (name === "grok" || name.startsWith("grok")) return "grok";
  return "pi";
}
