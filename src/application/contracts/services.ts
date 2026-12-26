import type { MediaPayload } from "../../domain/jobs/types.ts";
import type { PendingSteer, ToolActivity } from "./runtime.ts";

export interface RowAddress {
  conversationId?: number | null;
  loopRoundId?: number | null;
}

export interface ParsedRoundKey {
  loopId: string;
  round: number;
}

export interface AttachmentFile {
  path?: string;
  mime?: string | null;
  kind?: string | null;
}

export interface ExpandedAttachments {
  text: string;
  images: Array<{ type: string; data: string; mimeType: string; path: string }>;
}

export interface ConversationRow {
  id: number;
  thread_id: number;
  bot_id: string;
  agent_session_id?: string | null;
  reset_pending?: number | null;
  soul_id?: number | null;
}

export interface RoundRow {
  id: number;
  loop_id: string;
  round: number;
  agent_session_id?: string | null;
  harness_session_file?: string | null;
  thread_id?: number | null;
  started_at?: number | null;
  job_id?: string | null;
}

export interface SoulRow {
  id: number;
  name: string;
  content: string;
  created_by?: string | null;
  created_at?: string | null;
  updated_at: number;
}

export interface SavedSoul {
  id: number;
  created: boolean;
  changed: boolean;
}

export interface CommandFile {
  at?: string;
  op?: string;
  conversationId?: number | null;
  targetRoundId?: number | null;
  terminal?: boolean;
  id?: string;
  job?: string;
  key?: string | null;
  name?: string;
  text?: string;
  prompt?: string;
  head?: string;
  channel?: string | null;
  group?: string;
  thread?: string | null;
  cron?: string | null;
  title?: string | null;
  content?: string;
  state?: string;
  botId?: string | null;
  createdBy?: string | null;
  wait?: string;
  waitMs?: number;
  reason?: string;
  by?: string;
  scheduledOnly?: boolean;
  dueAt?: string | null;
  join?: boolean;
  graceMs?: number;
}

export interface LoopPrompt {
  text?: string;
  error?: string;
}

export interface NoticeTarget {
  refused?: string;
  channel?: string | null;
  group?: string;
}

export interface SessionSignal {
  ok?: boolean;
  open?: ToolActivity | null;
  lastEntryAt?: number | null;
}

export interface ApplicationServices {
  TOOL_GRACE_MS: number;
  addressBusy(db: unknown, address: RowAddress | null, options?: unknown): boolean;
  addressKey(address: RowAddress | null | undefined): string | null;
  addressOfJob(job: unknown): RowAddress | null;
  agentSessionIdForConversation(db: unknown, conversationId: unknown): string | null;
  appendRound(dir: string, loopId: string, entry: unknown): void;
  attachRoundThread(
    db: unknown,
    input?: {
      loopId?: unknown;
      round?: unknown;
      messageTs?: unknown;
      channel?: unknown;
      at?: number;
    },
  ): number | null;
  canonicalPromptPath(configDir: unknown, id: unknown): string;
  clearResetPending(db: unknown, conversationId: unknown): void;
  commandFilePath(dir: string, name: string): string;
  consumeSteers(db: unknown, jobId: unknown, seqs: unknown): number;
  conversationById(db: unknown, id: unknown): ConversationRow | null;
  conversationIdForKey(db: unknown, key: unknown): number | null;
  conversationNeedsReset(db: unknown, conversationId: unknown): boolean;
  conversationSoulId(db: unknown, conversationId: unknown): number | null;
  conversationsUsingSoul(db: unknown, soulId: unknown): Array<{ id: number }>;
  declaredTimeoutMs(
    open: { tools?: Array<{ declaredMs?: unknown }> } | null | undefined,
  ): number | null;
  deleteSoul(db: unknown, id: unknown): boolean;
  ensureLoop(db: unknown, loop: unknown, at?: number): string;
  expandAttachments(input: {
    prompt: string;
    attachments?: unknown[];
    includeText?: boolean;
  }): ExpandedAttachments;
  extractMedia(answer: unknown, options?: { maxBytes?: number }): MediaPayload;
  fileMtimeMs(file: string): number;
  headOfArgs(args: unknown): string;
  jobPromptPath(userPromptsDir: unknown, name: unknown): string;
  lastTurnEndedAt(
    db: unknown,
    conversationId: unknown,
    options?: { excludeJobId?: unknown },
  ): number | null;
  latestJobSender(
    db: unknown,
    conversationId: unknown,
  ): { author_type?: string | null; bot_id?: string | null } | null;
  listCommandFiles(dir: string): string[];
  listSouls(db: unknown): SoulRow[];
  loopDir(configDir: unknown, id: unknown): string;
  markSoulChanged(db: unknown, soulId: unknown): number[];
  parseRoundKey(key: unknown): ParsedRoundKey | null;
  pendingSteers(db: unknown, jobId: unknown): PendingSteer[];
  promptFileExists(file: string): boolean;
  pruneHistory(
    dir: string,
    nowMs?: number,
    options?: { retentionMs?: number; maxRounds?: number },
  ): number;
  pruneOldFiles(dir: string, retentionMs: number, nowMs?: number): string[];
  pruneStateDb(
    db: unknown,
    nowMs?: number,
    options?: { jobRetentionMs?: number; maxJobs?: number },
  ): number;
  readCommandJson(file: string): CommandFile | null;
  readPromptText(file: string): string;
  readSessionSignal(
    file: string,
    options?: { tailBytes?: number; maxBytes?: number },
  ): SessionSignal;
  rememberConversation(
    db: unknown,
    job: unknown,
    options?: { origin?: string },
  ): { threadId: number; conversationId: number } | null;
  rememberRound(
    db: unknown,
    input?: {
      loopId?: unknown;
      round?: unknown;
      jobId?: unknown;
      sessionId?: unknown;
      startedAt?: number;
    },
  ): number;
  removeCommandFile(file: string): void;
  removeLoopHistory(dir: string, loopId: string): void;
  requestConversationReset(db: unknown, conversationId: unknown): boolean;
  resolveLoopPrompt(file: string): LoopPrompt;
  resolveNoticeTarget(
    config: unknown,
    input?: { channel?: unknown; thread?: unknown; state?: unknown },
  ): NoticeTarget;
  roundById(db: unknown, id: unknown): RoundRow | null;
  roundFor(db: unknown, loopId: unknown, round: unknown): RoundRow | null;
  selfChain: () => string | undefined;
  setAgentSession(db: unknown, conversationId: unknown, sessionId: unknown): boolean;
  setConversationSoul(db: unknown, conversationId: unknown, soulId: unknown): boolean;
  setRoundAgentSession(db: unknown, roundId: unknown, sessionId: unknown): boolean;
  shouldAnnounceBoot(previousId: string | null, currentId: string | null): boolean;
  soulByName(db: unknown, name: unknown): SoulRow | null;
  soulForConversation(db: unknown, conversationId: unknown): SoulRow | null;
  threadTsForConversation(db: unknown, threadId: unknown): string | null;
  touchLoop(
    db: unknown,
    input?: { loopId?: unknown; round?: unknown; runId?: unknown; at?: number },
  ): void;
  upsertSoul(
    db: unknown,
    input: { name: string; content: string; createdBy?: unknown; at?: number },
  ): SavedSoul;
  validateLoopPrompt(input?: { id?: unknown; configDir?: unknown }): string | null;
  workerEnvWithShim(configDir: string, env?: NodeJS.ProcessEnv): Record<string, string>;
  writeCommandResult(file: string, result: unknown): void;
  writeJobPromptFile(userPromptsDir: unknown, name: unknown, prompt: unknown): string;
}
