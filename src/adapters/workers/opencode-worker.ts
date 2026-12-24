import { getOpencodeServerManager } from "./opencode-managers.ts";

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
}: { bin?: string; session?: any; cwd?: string; env?: Record<string, string>; log?: (...args: any[]) => void; deps?: Record<string, any>; resumeSessionId?: any; idleMs?: number } = {}) {
  const manager = getOpencodeServerManager({ bin, cwd, env, log, deps, idleMs });
  // DB id → resume; no id → open() POSTs without id and takes whatever OpenCode returns.
  return manager.sessionWorker(resumeSessionId, session, { resumeSessionId, title: session });
}
