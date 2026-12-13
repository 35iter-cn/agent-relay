import { HANDSHAKE_MS, STDERR_CAP, createAcpWorker, acpLoadOrNewSession } from "./acp.mjs";

export { HANDSHAKE_MS, STDERR_CAP };

/**
 * Claude ACP worker via the Zed bridge `@zed-industries/claude-code-acp` (bin `claude-code-acp`).
 * The bridge wraps @anthropic-ai/claude-agent-sdk; auth comes from the claude CLI env
 * (~/.claude/settings.json), so there is no ACP authenticate step.
 * Cancel = notification `session/cancel`. Steer mid-turn is degraded (queued).
 * `session/load` is optional: acpLoadOrNewSession falls back to session/new when the
 * bridge cannot resume.
 */
export function createClaudeWorker({
  bin = "claude-code-acp",
  session,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  handshakeMs = HANDSHAKE_MS,
  args = null,
  /** Prior ACP session id to `session/load`; omit to `session/new`. */
  resumeSessionId = null,
} = {}) {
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
        sessionNewParams: (dir) => ({ cwd: dir, mcpServers: [] }),
      });
    },
  });
}