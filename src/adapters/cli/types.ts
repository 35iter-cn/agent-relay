import type { Log, RelayConfig } from "../../application/contracts/config.ts";
import type { PlatformAdapter } from "../../application/contracts/messaging.ts";
import type { CommandResult } from "../../application/contracts/command.ts";
import type { CommandFile } from "../../application/contracts/services.ts";
import type { FetchLike } from "../slack/thread-reader.ts";
import type { ServiceAdapter, ServiceDeps } from "../service/types.ts";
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

export type DaemonStarter = (
  config: RelayConfig,
  log: Log,
  deps: Record<string, unknown>,
) => unknown;

export interface CommandDeps extends ServiceDeps {
  io?: Partial<CliIo>;
  env?: NodeJS.ProcessEnv;
  sendCommand?: SendCommandFn;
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

export interface CommandDescriptor {
  name: string;
  usage: string;
  summary: string;
  page: string | (() => string);
  actions?: string[];
  options?: Array<[string, string?]>;
  defaultAction?: boolean;
  run?: (parsed: ParsedCommand, config: RelayConfig, log: Log, deps: CommandDeps) => unknown;
}
