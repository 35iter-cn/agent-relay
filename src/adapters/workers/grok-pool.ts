import { createAcpPool } from "./acp-pool.ts";

/** Build a grok-configured ACP pool. */
export function createGrokPool(opts: Record<string, any> = {}) {
  return createAcpPool({
    ...opts,
    kind: "grok",
    bin: opts.bin ?? "grok",
    defaultArgs: opts.defaultArgs ?? ["--no-auto-update", "agent", "--always-approve", "stdio"],
    promptCompleteMethods: opts.promptCompleteMethods ?? ["session/prompt_complete", "_x.ai/session/prompt_complete"],
    handshake:
      opts.handshake ??
      (async ({ request, log }) => {
        const init = await request("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        });
        await request("authenticate", { methodId: "cached_token", _meta: { headless: true } }).catch((error: any) => {
          log("warn", "acp-auth", String(error instanceof Error ? error.message : error));
          return null;
        });
        return init;
      }),
  });
}

