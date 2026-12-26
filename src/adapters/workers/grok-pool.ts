import { createAcpPool } from "./acp-pool.ts";
import type { WorkerFactoryOptions } from "../../application/contracts/runtime.ts";
import type { AcpPoolOptions } from "./acp-pool-types.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

/** Build a grok-configured ACP pool. */
export function createGrokPool(opts: WorkerFactoryOptions = {}) {
  return createAcpPool({
    ...opts,
    kind: "grok",
    bin: opts.bin ?? "grok",
    defaultArgs: opts.defaultArgs ?? ["--no-auto-update", "agent", "--always-approve", "stdio"],
    promptCompleteMethods: opts.promptCompleteMethods ?? [
      "session/prompt_complete",
      "_x.ai/session/prompt_complete",
    ],
    handshake:
      (opts.handshake as AcpPoolOptions["handshake"] | undefined) ??
      (async ({ request, log }) => {
        const init = await request("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        });
        await request("authenticate", {
          methodId: "cached_token",
          _meta: { headless: true },
        }).catch((error: unknown) => {
          log("warn", "acp-auth", errorMessage(error));
          return null;
        });
        return init;
      }),
  });
}
