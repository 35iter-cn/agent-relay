import { HANDSHAKE_MS, AcpWorker, acpLoadOrNewSession } from "./acp.ts";
import type { AcpHandshakeApi } from "./acp-contract.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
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

type Frame = Record<string, unknown>;

const GROK_DEFAULT_ARGS = ["--no-auto-update", "agent", "--always-approve", "stdio"];
const GROK_PROMPT_COMPLETE_METHODS = ["session/prompt_complete", "_x.ai/session/prompt_complete"];

/**
 * Grok ACP worker: `grok agent --always-approve stdio`.
 * Cancel = notification `session/cancel`. Steer mid-turn is degraded (queued).
 */
export class GrokWorker implements WorkerHandle {
  readonly mode = "acp";
  readonly kind = "grok";
  readonly pid: number | null;
  readonly session: unknown;
  private readonly worker: AcpWorker;

  get steerMode(): "native" | "none" {
    return this.worker.steerMode;
  }

  constructor({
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
    this.worker = new AcpWorker({
      kind: "grok",
      bin,
      session,
      cwd,
      env,
      log,
      deps,
      handshakeMs,
      args,
      defaultArgs: GROK_DEFAULT_ARGS,
      resumeSessionId,
      // Grok also emits a vendor alias for prompt completion.
      promptCompleteMethods: GROK_PROMPT_COMPLETE_METHODS,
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
    const initMeta = init && typeof init._meta === "object" ? (init._meta as Frame) : {};
    const steering =
      initMeta.steering && typeof initMeta.steering === "object"
        ? (initMeta.steering as Frame)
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
      const authError = auth.error && typeof auth.error === "object" ? (auth.error as Frame) : {};
      throw new Error(String(authError.message ?? auth.error));
    }
    return acpLoadOrNewSession({
      request,
      log,
      cwd,
      resumeSessionId,
      setSessionId,
      sessionNewParams: (dir: string) => ({
        cwd: dir,
        mcpServers: [],
        _meta: { yoloMode: true },
      }),
    });
  }

  exited(): WorkerExit | null {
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

const GROK_POOL_MAX_SESSIONS = 3;
const GROK_POOL_MAX_AGE_MS = 4 * 3_600_000;

const GROK_POOL_HANDSHAKE: AcpPoolHandshake = async ({ request, log }) => {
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
