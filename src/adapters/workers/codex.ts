import {
  ACP_CLIENT_CAPABILITIES,
  AcpPool,
  AcpPoolManager,
  type AcpPoolHandshake,
  type AcpPoolProfile,
  type AcpPoolWorkerOptions,
  type AcpLazySessionWorker,
} from "./acp-pool.ts";

const CODEX_POOL_MAX_SESSIONS = 3;
const CODEX_POOL_MAX_AGE_MS = 24 * 3_600_000;

const CODEX_POOL_HANDSHAKE: AcpPoolHandshake = async ({ request }) =>
  request("initialize", {
    protocolVersion: 1,
    clientCapabilities: ACP_CLIENT_CAPABILITIES,
  });

const CODEX_POOL_PROFILE: AcpPoolProfile = {
  kind: "codex",
  defaultBin: "codex-acp",
  poolIdPrefix: "pool-codex",
  defaultArgs: [],
  promptCompleteMethods: [],
  maxSessions: CODEX_POOL_MAX_SESSIONS,
  maxAgeMs: CODEX_POOL_MAX_AGE_MS,
  handshake: CODEX_POOL_HANDSHAKE,
  sessionNewParams: (cwd) => ({
    cwd,
    mcpServers: [],
    configOptions: [{ configId: "mode", type: "id", value: "agent-full-access" }],
  }),
  stopReasonMap: { end_turn: "stop", max_tokens: "length", cancelled: "aborted" },
};

export type CodexWorkerOptions = AcpPoolWorkerOptions;

export class CodexPool extends AcpPool {
  constructor(options: AcpPoolWorkerOptions = {}) {
    super(options, CODEX_POOL_PROFILE);
  }
}

export class CodexPoolManager extends AcpPoolManager {
  constructor(options: AcpPoolWorkerOptions = {}) {
    super(options, CODEX_POOL_PROFILE, (opts) => new CodexPool(opts));
  }
}

const codexManagers = new Map<string, CodexPoolManager>();

function getCodexPoolManager(options: CodexWorkerOptions = {}): CodexPoolManager {
  const bin = options.bin ?? "codex-acp";
  let manager = codexManagers.get(bin);
  if (!manager) {
    manager = new CodexPoolManager(options);
    codexManagers.set(bin, manager);
  }
  return manager;
}

export async function resetCodexPoolManagers(): Promise<void> {
  const live = [...codexManagers.values()];
  codexManagers.clear();
  await Promise.all(live.map((manager) => manager.close().catch(() => {})));
}

export function createCodexPooledWorker(options: CodexWorkerOptions = {}): AcpLazySessionWorker {
  return getCodexPoolManager(options).sessionWorker(options);
}
