import {
  AcpPool,
  AcpPoolManager,
  type AcpPoolHandshake,
  type AcpPoolProfile,
  type AcpPoolWorkerOptions,
  type AcpLazySessionWorker,
} from "./acp-pool.ts";

const OMP_POOL_MAX_SESSIONS = 3;
const OMP_POOL_MAX_AGE_MS = 4 * 3_600_000;

const OMP_POOL_HANDSHAKE: AcpPoolHandshake = async ({ request }) =>
  request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
  });

const OMP_POOL_PROFILE: AcpPoolProfile = {
  kind: "omp",
  defaultBin: "omp",
  poolIdPrefix: "pool-omp",
  defaultArgs: ["--mode", "acp", "--auto-approve"],
  promptCompleteMethods: [],
  maxSessions: OMP_POOL_MAX_SESSIONS,
  maxAgeMs: OMP_POOL_MAX_AGE_MS,
  handshake: OMP_POOL_HANDSHAKE,
  sessionNewParams: (cwd) => ({ cwd, mcpServers: [] }),
  stopReasonMap: { end_turn: "stop", max_tokens: "length", cancelled: "aborted" },
  stripTurnEnv: true,
};

export type OmpWorkerOptions = AcpPoolWorkerOptions;

export class OmpPool extends AcpPool {
  constructor(options: OmpWorkerOptions = {}) {
    super(options, OMP_POOL_PROFILE);
  }
}

export class OmpPoolManager extends AcpPoolManager {
  constructor(options: OmpWorkerOptions = {}) {
    super(options, OMP_POOL_PROFILE, (opts) => new OmpPool(opts));
  }
}

const ompManagers = new Map<string, OmpPoolManager>();

function getOmpPoolManager(options: OmpWorkerOptions = {}): OmpPoolManager {
  const bin = options.bin ?? "omp";
  let manager = ompManagers.get(bin);
  if (!manager) {
    manager = new OmpPoolManager(options);
    ompManagers.set(bin, manager);
  }
  return manager;
}

export async function resetOmpPoolManagers(): Promise<void> {
  const live = [...ompManagers.values()];
  ompManagers.clear();
  await Promise.all(live.map((manager) => manager.close().catch(() => {})));
}

export function createOmpPooledWorker(options: OmpWorkerOptions = {}): AcpLazySessionWorker {
  return getOmpPoolManager(options).sessionWorker(options);
}
