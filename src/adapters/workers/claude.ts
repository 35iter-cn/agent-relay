import { HANDSHAKE_MS, STDERR_CAP, createAcpWorker, acpLoadOrNewSession } from "./acp.ts";

export { HANDSHAKE_MS, STDERR_CAP };

/**
 * Claude ACP worker via `@agentclientprotocol/claude-agent-acp` (bin `claude-agent-acp`).
 * The bridge wraps @anthropic-ai/claude-agent-sdk; auth comes from the claude CLI env
 * (~/.claude/settings.json), so there is no ACP authenticate step.
 * Cancel = notification `session/cancel`. Steer mid-turn is degraded (queued).
 * `session/load` is optional: acpLoadOrNewSession falls back to session/new when the
 * bridge cannot resume.
 */
export function createClaudeWorker({
  bin = "claude-agent-acp",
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
    kind: "claude",
    bin,
    session,
    cwd,
    env,
    log,
    deps,
    handshakeMs,
    args,
    defaultArgs: [],
    resumeSessionId,
    handshake: async ({ request, log, cwd: workdir, resumeSessionId: resume, setSessionId }) => {
      await request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      });
      return acpLoadOrNewSession({
        request,
        log,
        cwd: workdir,
        resumeSessionId: resume,
        setSessionId,
        sessionNewParams: (dir: string) => ({ cwd: dir, mcpServers: [] }),
      });
    },
  });
}