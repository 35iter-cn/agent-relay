import type { TimerHandle } from "../shared/clock.ts";

export type SpawnFn = (...args: never[]) => unknown;

export interface WorkerFactoryOptions {
  bin?: string;
  botId?: string;
  session?: unknown;
  cwd?: string;
  env?: Record<string, string>;
  deps?: Record<string, unknown>;
  handshakeMs?: number;
  args?: string[] | null;
  defaultArgs?: string[];
  resumeSessionId?: string | null;
  idleMs?: number;
  startupMs?: number;
  now?: () => number;
  poolId?: string | null;
  promptCompleteMethods?: string[];
  handshake?: (api: unknown) => Promise<unknown>;
  maxSessions?: number;
  maxAgeMs?: number;
  kind?: string;
}

export type WorkerFactory = (options: WorkerFactoryOptions) => WorkerHandle;

export interface WorkerStateSnapshot {
  isStreaming?: boolean;
  pendingMessageCount?: number;
  sessionId?: string | null;
  sessionFile?: string | null;
  messageCount?: number;
  poolId?: string | null;
  pid?: number | null;
  slots?: number;
}

export interface WorkerExit {
  code: number | null;
  signal: string | null;
}

export interface WorkerPromptInput {
  text: string;
  images?: Array<{ type?: string; data: string; mimeType: string; path?: string }>;
}

export interface InteractionRecord {
  sessionId?: string | null;
  method?: string | null;
  toolCallId?: string | null;
  declinedWith?: string | null;
  type?: string;
  text?: string | null;
  stopReason?: string | null;
  via?: string | null;
  promptId?: string | null;
  chars?: number;
  aborted?: boolean;
  handled?: boolean;
  toolName?: string | null;
  args?: unknown;
  isError?: boolean;
  message?: MessageRecord | null;
  tool?: { status?: string; toolCall?: { status?: string } } | null;
  promptBusy?: boolean;
}

export interface MessageRecord {
  role?: string;
  content?: MessagePart[];
  stopReason?: string | null;
}

export interface MessagePart {
  type?: string;
  text?: string;
}

export interface WorkerHandle {
  readonly mode?: string;
  readonly kind?: string;
  readonly pid?: number | null;
  readonly poolId?: string | null;
  readonly acpSessionId?: string | null;
  readonly steerMode?: "native" | "none";
  exited: () => boolean | WorkerExit | null;
  state: (opts?: { timeoutMs?: number }) => Promise<WorkerStateSnapshot | null>;
  prompt: (input: WorkerPromptInput) => Promise<string>;
  steer: (input: WorkerPromptInput) => Promise<string | null>;
  abort: (opts?: { timeoutMs?: number }) => Promise<unknown>;
  kill: (signal: string) => boolean | void;
  stderrTail: (limit?: number) => string;
  onEvent: (listener: (record: InteractionRecord) => void) => () => void;
  onExit: (listener: (exited: WorkerExit) => void) => () => void;
  waitSettled?: (timeoutMs?: number) => Promise<boolean>;
  hasOtherRunning?: () => boolean;
  close: () => Promise<void>;
  setWakeBusy?: (busy: boolean) => void;
  command?: (type: string) => Promise<unknown>;
}

export interface ProbeResult {
  kind: string;
  pending: number;
}

export interface TurnOutcome {
  handled?: boolean;
  exit?: boolean;
  code?: number | null;
  signal?: string | null;
  aborted?: boolean;
  stopReason?: string | null;
}

export type { TimerHandle };

export type WorkerRecord = Record<string, unknown>;

export interface WorkerImage {
  type?: string;
  data: string;
  mimeType: string;
  path?: string;
}

export type WorkerListener = (record: InteractionRecord) => void;
export type ExitListener = (exited: { code: number | null; signal: string | null }) => void;

export function textOf(value: unknown, fallback: string = ""): string {
  return value == null ? fallback : String(value);
}
