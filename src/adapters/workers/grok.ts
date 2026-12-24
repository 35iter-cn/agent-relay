import { HANDSHAKE_MS, STDERR_CAP, createAcpWorker, acpLoadOrNewSession } from "./acp.ts";
import { createGrokPool } from "./acp-pool.ts";

export { HANDSHAKE_MS, STDERR_CAP, createGrokPool };

/**
 * Grok ACP worker: `grok agent --always-approve stdio`.
 * Cancel = notification `session/cancel`. Steer mid-turn is degraded (queued).
 */
export function createGrokWorker({
  bin = "grok",
  session,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  handshakeMs = HANDSHAKE_MS,
  args = null,
  /** Prior ACP session id to `session/load`; omit to `session/new`. */
  resumeSessionId = null,
}: { bin?: string; session?: any; cwd?: string; env?: Record<string, string>; log?: (...args: any[]) => void; deps?: Record<string, any>; handshakeMs?: number; args?: string[] | null; resumeSessionId?: any } = {}) {
  return createAcpWorker({
    kind: "grok",
    bin,
    session,
    cwd,
    env,
    log,
    deps,
    handshakeMs,
    args,
    defaultArgs: ["--no-auto-update", "agent", "--always-approve", "stdio"],
    resumeSessionId,
    // Grok also emits a vendor alias for prompt completion.
    promptCompleteMethods: ["session/prompt_complete", "_x.ai/session/prompt_complete"],
    handshake: async ({ request, log, cwd: workdir, resumeSessionId: resume, setSessionId, setSteering }) => {
      const init = await request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      });
      setSteering?.(init?._meta?.steering?.supported);
      const auth = await request("authenticate", { methodId: "cached_token", _meta: { headless: true } }).catch((error: any) => {
        log("warn", "acp-auth", String(error instanceof Error ? error.message : error));
        return null;
      });
      if (auth?.error) throw new Error(String(auth.error.message ?? auth.error));
      return acpLoadOrNewSession({
        request,
        log,
        cwd: workdir,
        resumeSessionId: resume,
        setSessionId,
        sessionNewParams: (dir: string) => ({ cwd: dir, mcpServers: [], _meta: { yoloMode: true } }),
      });
    },
  });
}
