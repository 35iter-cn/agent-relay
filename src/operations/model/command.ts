export interface CommandInput {
  at?: string;
  op?: string;
  turn?: string;
  conversationId?: number | null;
  targetRoundId?: number | null;
  roundId?: number | null;
  identitySource?: string | null;
  name?: string;
  prompt?: string;
  dueAt?: string;
  join?: boolean;
  graceMs?: number;
  id?: string;
  cron?: string;
  title?: string | null;
  botId?: string | null;
  state?: string;
  soul?: string;
  text?: string;
  content?: string;
  head?: string;
  channel?: string | null;
  group?: string;
  thread?: string | null;
  through?: string | null;
  wait?: string;
  waitMs?: number;
  reason?: string;
  by?: string;
  scheduledOnly?: boolean;
  limit?: number;
}

export interface CommandResult {
  ok: boolean;
  refused?: string;
  [key: string]: unknown;
}

export interface CommandUseCase {
  readonly ops: readonly string[];
  execute(command: CommandInput): Promise<CommandResult> | CommandResult;
}

export interface CommandQueue {
  listPending(): string[];
  filePath(name: string): string;
  read(file: string): CommandInput;
  remove(file: string): void;
  writeResult(file: string, result: CommandResult): void;
}
