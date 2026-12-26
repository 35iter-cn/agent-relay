import { HANDSHAKE_MS, AcpWorker, acpLoadOrNewSession } from "./acp.ts";
import type { AcpHandshakeApi } from "./acp-contract.ts";
import type {
  WorkerExit,
  WorkerFactoryOptions,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener } from "./types.ts";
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
 * Cancel = notification `session/cancel`. Steer mid-turn is degraded (queued).
 * `session/load` is optional: acpLoadOrNewSession falls back to session/new when the
 * bridge cannot resume.
 */
export class ClaudeWorker implements WorkerHandle {
  readonly mode = "acp";
  readonly kind = "claude";
  readonly pid: number | null;
  readonly session: unknown;
  private readonly worker: AcpWorker;

  get steerMode(): "native" | "none" {
    return this.worker.steerMode;
  }

  constructor({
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
  }: WorkerFactoryOptions = {}) {
    this.worker = new AcpWorker({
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
      handshake: this.handshake.bind(this),
    });
    this.pid = this.worker.pid ?? null;
    this.session = session;
  }

  private async handshake({
    request,
    log,
    cwd,
    resumeSessionId,
    setSessionId,
    setSteering,
  }: AcpHandshakeApi): Promise<string> {
    const init = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    });
    const meta =
      init && typeof init._meta === "object" && init._meta
        ? (init._meta as Record<string, unknown>)
        : {};
    const steering =
      meta.steering && typeof meta.steering === "object"
        ? (meta.steering as Record<string, unknown>)
        : {};
    setSteering?.(Boolean(steering.supported));
    return acpLoadOrNewSession({
      request,
      log,
      cwd,
      resumeSessionId,
      setSessionId,
      sessionNewParams: (dir: string) => ({ cwd: dir, mcpServers: [] }),
    });
  }

  exited(): boolean | WorkerExit | null {
    return this.worker.exited();
  }

  kill(signal: string): boolean | void {
    return this.worker.kill(signal);
  }

  stderrTail(limit: number = 1024): string {
    return this.worker.stderrTail(limit);
  }

  write(record: Record<string, unknown>): boolean {
    return this.worker.write(record);
  }

  command(type: string): Promise<unknown> {
    return this.worker.command(type);
  }

  onEvent(listener: WorkerListener): () => boolean {
    return this.worker.onEvent(listener);
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    return this.worker.onExit(listener);
  }

  state(): Promise<WorkerStateSnapshot> {
    return this.worker.state();
  }

  prompt(opts: WorkerPromptInput): Promise<string> {
    return this.worker.prompt(opts);
  }

  steer(opts: WorkerPromptInput): Promise<string | null> {
    return this.worker.steer(opts);
  }

  abort(): Promise<unknown> {
    return this.worker.abort();
  }

  close(): Promise<void> {
    return this.worker.close();
  }
}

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
