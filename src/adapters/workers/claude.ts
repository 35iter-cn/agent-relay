import { HANDSHAKE_MS, createAcpWorker, acpLoadOrNewSession, type AcpWorker } from "./acp.ts";
import type { AcpHandshakeApi } from "./acp-contract.ts";
import type {
  WorkerExit,
  WorkerFactoryOptions,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener } from "./types.ts";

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
    this.worker = createAcpWorker({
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
  }: AcpHandshakeApi): Promise<string> {
    await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    });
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

export function createClaudeWorker(options: WorkerFactoryOptions = {}): ClaudeWorker {
  return new ClaudeWorker(options);
}
