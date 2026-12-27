import { errorMessage } from "../../domain/shared/errors.ts";
import { log } from "../../application/shared/log.ts";
import {
  AcpPool,
  AcpPoolManager,
  type AcpPoolHandshake,
  type AcpPoolProfile,
  type AcpPoolWorkerOptions,
  type AcpLazySessionWorker,
} from "./acp-pool.ts";

const GROK_DEFAULT_ARGS = ["--no-auto-update", "agent", "--always-approve", "stdio"];
const GROK_PROMPT_COMPLETE_METHODS = ["session/prompt_complete", "_x.ai/session/prompt_complete"];

/**
 * Grok ACP worker: `grok agent --always-approve stdio`.
 * Cancel = notification `session/cancel`. Steer mid-turn is degraded (queued).
 */
const GROK_POOL_MAX_SESSIONS = 3;
const GROK_POOL_MAX_AGE_MS = 4 * 3_600_000;

const GROK_POOL_HANDSHAKE: AcpPoolHandshake = async ({ request }) => {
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
};

const GROK_POOL_PROFILE: AcpPoolProfile = {
  kind: "grok",
  defaultBin: "grok",
  poolIdPrefix: "pool-grok",
  defaultArgs: GROK_DEFAULT_ARGS,
  promptCompleteMethods: GROK_PROMPT_COMPLETE_METHODS,
  maxSessions: GROK_POOL_MAX_SESSIONS,
  maxAgeMs: GROK_POOL_MAX_AGE_MS,
  handshake: GROK_POOL_HANDSHAKE,
  sessionNewParams: (cwd) => ({ cwd, mcpServers: [], _meta: { yoloMode: true } }),
};

export type GrokWorkerOptions = AcpPoolWorkerOptions;

export class GrokPool extends AcpPool {
  constructor(options: AcpPoolWorkerOptions = {}) {
    super(options, GROK_POOL_PROFILE);
  }
}

export class GrokPoolManager extends AcpPoolManager {
  constructor(options: AcpPoolWorkerOptions = {}) {
    super(options, GROK_POOL_PROFILE, (opts) => new GrokPool(opts));
  }
}

const grokManagers = new Map<string, GrokPoolManager>();

function getGrokPoolManager(options: GrokWorkerOptions = {}): GrokPoolManager {
  const bin = options.bin ?? "grok";
  let manager = grokManagers.get(bin);
  if (!manager) {
    manager = new GrokPoolManager(options);
    grokManagers.set(bin, manager);
  }
  return manager;
}

export async function resetGrokPoolManagers(): Promise<void> {
  const live = [...grokManagers.values()];
  grokManagers.clear();
  await Promise.all(live.map((manager) => manager.close().catch(() => {})));
}

export function createGrokPooledWorker(options: GrokWorkerOptions = {}): AcpLazySessionWorker {
  return getGrokPoolManager(options).sessionWorker(options);
}
