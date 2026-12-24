import { getOpencodeServerManager } from "./opencode-managers.ts";
import type { WorkerFactoryOptions } from "../../application/contracts/runtime.ts";

/**
 * Worker factory entry used by core for the `opencode` kind.
 * Returns a facade over one session; `sessionEntry()`/`prompt()` start the shared server lazily.
 */
export function createOpencodeServerWorker({
  bin = "opencode",
  session,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  resumeSessionId = null,
  idleMs,
}: WorkerFactoryOptions = {}) {
  const manager = getOpencodeServerManager({ bin, cwd, env, log, deps, idleMs });
  // DB id → resume; no id → open() POSTs without id and takes whatever OpenCode returns.
  const sessionId = session == null ? null : String(session);
  return manager.sessionWorker(resumeSessionId, sessionId, { resumeSessionId, title: sessionId });
}
