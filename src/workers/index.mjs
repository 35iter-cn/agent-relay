import { createPiWorker, expandAttachments } from "./pi.mjs";
import { createGrokWorker } from "./grok.mjs";

export { expandAttachments };

/** Factory for a worker kind. Tests may pass deps.workerFactory to bypass. */
export function createWorkerFactory({ kind = "pi" } = {}) {
  if (kind === "pi" || kind === undefined || kind === null) {
    return (opts) => createPiWorker(opts);
  }
  if (kind === "grok") {
    return (opts) => createGrokWorker(opts);
  }
  throw new Error(`worker kind not registered: ${kind}`);
}

export function workerKindFromBin(bin) {
  const name = String(bin ?? "").split(/[/\\]/).pop() ?? "";
  if (name === "grok" || name.startsWith("grok")) return "grok";
  return "pi";
}
