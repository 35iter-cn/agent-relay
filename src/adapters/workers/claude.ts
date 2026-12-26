import {
  AcpPool,
  AcpPoolManager,
  type AcpPoolHandshake,
  type AcpPoolProfile,
  type AcpPoolWorkerOptions,
  type AcpLazySessionWorker,
} from "./acp-pool.ts";

/**
 * Claude ACP worker via `@agentclientprotocol/claude-agent-acp` (bin `claude-agent-acp`).
 * The bridge wraps @anthropic-ai/claude-agent-sdk; auth comes from the claude CLI env
 * (~/.claude/settings.json), so there is no ACP authenticate step.
 */
const CLAUDE_PROMPT_COMPLETE_METHODS = ["session/prompt_complete"];
const CLAUDE_POOL_MAX_SESSIONS = 3;
const CLAUDE_POOL_MAX_AGE_MS = 4 * 3_600_000;

const CLAUDE_POOL_HANDSHAKE: AcpPoolHandshake = async ({ request }) =>
  request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
  });

const CLAUDE_POOL_PROFILE: AcpPoolProfile = {
  kind: "claude",
  defaultBin: "claude-agent-acp",
  poolIdPrefix: "pool-claude",
  defaultArgs: [],
  promptCompleteMethods: CLAUDE_PROMPT_COMPLETE_METHODS,
  maxSessions: CLAUDE_POOL_MAX_SESSIONS,
  maxAgeMs: CLAUDE_POOL_MAX_AGE_MS,
  handshake: CLAUDE_POOL_HANDSHAKE,
  sessionNewParams: (cwd) => ({ cwd, mcpServers: [] }),
};

export type ClaudeWorkerOptions = AcpPoolWorkerOptions;

export class ClaudePool extends AcpPool {
  constructor(options: AcpPoolWorkerOptions = {}) {
    super(options, CLAUDE_POOL_PROFILE);
  }
}

export class ClaudePoolManager extends AcpPoolManager {
  constructor(options: AcpPoolWorkerOptions = {}) {
    super(options, CLAUDE_POOL_PROFILE, (opts) => new ClaudePool(opts));
  }
}

const claudeManagers = new Map<string, ClaudePoolManager>();

function getClaudePoolManager(options: ClaudeWorkerOptions = {}): ClaudePoolManager {
  const bin = options.bin ?? "claude-agent-acp";
  let manager = claudeManagers.get(bin);
  if (!manager) {
    manager = new ClaudePoolManager(options);
    claudeManagers.set(bin, manager);
  }
  return manager;
}

export async function resetClaudePoolManagers(): Promise<void> {
  const live = [...claudeManagers.values()];
  claudeManagers.clear();
  await Promise.all(live.map((manager) => manager.close().catch(() => {})));
}

export function createClaudePooledWorker(options: ClaudeWorkerOptions = {}): AcpLazySessionWorker {
  return getClaudePoolManager(options).sessionWorker(options);
}
