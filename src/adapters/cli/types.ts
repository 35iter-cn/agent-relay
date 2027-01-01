import type { RelayConfig } from "../../application/contracts/config.ts";
import type { PlatformAdapter } from "../../application/contracts/messaging.ts";
import type { CommandResult } from "../../application/contracts/command.ts";
import type { CommandFile } from "../../application/contracts/types.ts";
import type { FetchLike } from "../slack/thread-reader.ts";
import type { ServiceAdapter, ServiceDeps } from "../service/types.ts";
import type { RoundEntry } from "../persistence/loop-history.ts";
import type { LockInfo, WaitLockDeps } from "../shared/instance-lock.ts";
import type { CliIo } from "./io.ts";

export type CliFlags = Record<string, unknown>;

export interface ParsedCommand {
  verb: string;
  positional: string[];
  flags: CliFlags;
}

export type CommandPayload = Partial<CommandResult>;

export interface DispatchResult {
  delivered: boolean;
  result: CommandPayload | null;
  file: string;
}

export type SendCommandFn = (
  config: RelayConfig,
  command: CommandFile,
  options?: { waitMs?: number; sleep?: (ms: number) => Promise<unknown> },
) => Promise<DispatchResult>;

export type DaemonStarter = (config: RelayConfig, deps: Record<string, unknown>) => unknown;

export interface CommandDeps extends ServiceDeps {
  io?: Partial<CliIo>;
  env?: NodeJS.ProcessEnv;
  sendCommand?: SendCommandFn;
  /** Read-only round-history queries the composition root injects; the CLI never opens the state db itself. */
  history?: {
    findRound(runId: unknown): RoundEntry | null;
    listRounds(loopId: string, options?: { limit?: number }): RoundEntry[];
  };
  /** Idempotent JSONL→SQLite ledger backfill against the composition root's db handle. */
  legacyImport?: (dir: string) => number;
  /** Read-only harness-session → turn identity lookup, injected by the composition root. */
  identity?: {
    forHarnessSession(sessionId: string): {
      conversationId: number | null;
      loopRoundId: number | null;
      channel: string | null;
      thread: string | null;
      botId: string | null;
      ambiguous?: boolean;
    } | null;
  };
  stdin?: AsyncIterable<unknown> & { isTTY?: boolean; read?: unknown };
  isTTY?: boolean;
  readLock?: (dir: string) => LockInfo | null;
  alive?: (holder: LockInfo | null | undefined) => boolean;
  waitForLock?: (dir: string, timeoutMs: number, opts?: WaitLockDeps) => Promise<number | null>;
  waitLockGone?: (dir: string, timeoutMs: number, opts?: WaitLockDeps) => Promise<boolean>;
  sleep?: (ms: number) => Promise<unknown>;
  pollMs?: number;
  waitMs?: number;
  killWaitMs?: number;
  kill?: (pid: number) => unknown;
  service?: ServiceAdapter;
  nowMs?: number;
  adapter?: PlatformAdapter | null;
  startDaemon?: DaemonStarter;
  serve?: Record<string, unknown>;
  up?: Record<string, unknown>;
  down?: Record<string, unknown>;
  status?: Record<string, unknown>;
  fetchFn?: FetchLike;
}
