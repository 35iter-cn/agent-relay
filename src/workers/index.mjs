import { createPiWorker, expandAttachments } from "./pi.mjs";

export { expandAttachments };

/** Default factory: Pi RPC. Grok ACP lands in P-4 via `createGrokWorker`. */
export function createWorkerFactory({ kind = "pi" } = {}) {
  if (kind === "pi" || kind === undefined || kind === null) {
    return (opts) => createPiWorker(opts);
  }
  throw new Error(`worker kind not registered: ${kind}`);
}

export function workerKindFromBin(bin) {
  const name = String(bin ?? "").split(/[/\\]/).pop() ?? "";
  if (name === "grok" || name.startsWith("grok")) return "grok";
  return "pi";
}
