import { HANDSHAKE_MS, STDERR_CAP, createAcpWorker, acpLoadOrNewSession } from "./acp.mjs";
import { createOpencodePool } from "./acp-pool.mjs";

export { HANDSHAKE_MS, STDERR_CAP, createOpencodePool };

/**
 * OpenCode ACP worker: `opencode acp`.
 * Same shared ACP surface as grok; cancel is a notification; mid-turn steer is degraded.
 */
export function createOpencodeWorker({
  bin = "opencode",
  session,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  handshakeMs = HANDSHAKE_MS,
  args = null,
  resumeSessionId = null,
} = {}) {
  return createAcpWorker({
    kind: "opencode",
    bin,
    session,
    cwd,
    env,
    log,
    deps,
    handshakeMs,
    args,
    defaultArgs: ["acp"],
    resumeSessionId,
    handshake: async ({ request, notify, log, cwd: workdir, resumeSessionId: resume, setSessionId, setSteering }) => {
      const init = await request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "agent-relay", version: "0" },
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      });
      setSteering?.(init?._meta?.steering?.supported);
      notify("initialized", {});
      await request("authenticate", { methodId: "opencode-login" }).catch((error) => {
        log("warn", "acp-auth", String(error?.message ?? error));
        return null;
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
