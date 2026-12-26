import { HANDSHAKE_MS, createAcpWorker, acpLoadOrNewSession } from "./acp.ts";
import type { WorkerFactoryOptions } from "../../application/contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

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
}: WorkerFactoryOptions = {}) {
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
    handshake: async ({
      request,
      log,
      cwd: workdir,
      resumeSessionId: resume,
      setSessionId,
      setSteering,
    }) => {
      const init = await request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      });
      const initMeta =
        init && typeof init._meta === "object" ? (init._meta as Record<string, unknown>) : {};
      const steering =
        initMeta.steering && typeof initMeta.steering === "object"
          ? (initMeta.steering as Record<string, unknown>)
          : {};
      setSteering?.(Boolean(steering.supported));
      const auth = await request("authenticate", {
        methodId: "cached_token",
        _meta: { headless: true },
      }).catch((error: unknown) => {
        log("warn", "acp-auth", errorMessage(error));
        return null;
      });
      if (auth?.error) {
        const authError =
          auth.error && typeof auth.error === "object"
            ? (auth.error as Record<string, unknown>)
            : {};
        throw new Error(String(authError.message ?? auth.error));
      }
      return acpLoadOrNewSession({
        request,
        log,
        cwd: workdir,
        resumeSessionId: resume,
        setSessionId,
        sessionNewParams: (dir: string) => ({
          cwd: dir,
          mcpServers: [],
          _meta: { yoloMode: true },
        }),
      });
    },
  });
}
