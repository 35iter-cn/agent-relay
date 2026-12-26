import type { MediaPayload } from "../../domain/jobs/types.ts";
import type { PendingSteer } from "./runtime.ts";
import type {
  CommandFile,
  ConversationRow,
  LoopPrompt,
  NoticeTarget,
  RowAddress,
  SavedSoul,
  SoulRow,
  RoundRow,
  ExpandedAttachments,
} from "./services.ts";

export interface AddressRepository {
  slotFor(key: unknown, job?: unknown): unknown;
  addressOfJob(job: unknown): RowAddress | null;
  jobAddress(job: unknown, key: unknown): RowAddress | null;
  addressBusy(
    address: RowAddress | null | undefined,
    options?: { excludeJobId?: unknown },
  ): boolean;
  roundIdFor(loopId: unknown, round: unknown): number | null;
}

export interface ConversationRepositoryPort {
  conversationById(id: unknown): ConversationRow | null;
  conversationIdForKey(key: unknown): number | null;
  threadTsForConversation(threadId: unknown): string | null;
  latestJobSender(
    conversationId: unknown,
  ): { author_type?: string | null; bot_id?: string | null } | null;
  lastTurnEndedAt(conversationId: unknown, options?: { excludeJobId?: unknown }): number | null;
  clearResetPending(conversationId: unknown): void;
  conversationNeedsReset(conversationId: unknown): boolean;
  setAgentSession(conversationId: unknown, sessionId: unknown): boolean;
}

export interface SoulRepositoryPort {
  conversationSoulId(conversationId: unknown): number | null;
  conversationsUsingSoul(soulId: unknown): Array<{ id: number }>;
  deleteSoul(id: unknown): boolean;
  listSouls(): SoulRow[];
  markSoulChanged(soulId: unknown): number[];
  requestConversationReset(conversationId: unknown): boolean;
  setConversationSoul(conversationId: unknown, soulId: unknown): boolean;
  soulByName(name: unknown): SoulRow | null;
  soulForConversation(conversationId: unknown): SoulRow | null;
  upsertSoul(input: {
    name: unknown;
    content: unknown;
    createdBy?: unknown;
    at?: number;
  }): SavedSoul;
}

export interface LoopRepositoryPort {
  ensure(loop: unknown, at?: number): unknown;
  touch(input: { loopId?: unknown; round?: unknown; runId?: unknown; at?: number }): void;
  rememberRound(input: {
    loopId?: unknown;
    round?: unknown;
    jobId?: unknown;
    sessionId?: unknown;
    startedAt?: number;
  }): number;
  roundFor(loopId: unknown, round: unknown): RoundRow | null;
  roundById(id: unknown): RoundRow | null;
  attachRoundThread(input: {
    loopId?: unknown;
    round?: unknown;
    messageTs?: unknown;
    channel?: unknown;
    at?: number;
  }): number | null;
}

export interface LoopHistoryPort {
  appendRound(dir: string, loopId: string, entry: unknown): void;
  removeLoopHistory(dir: string, loopId: string): void;
  pruneHistory(
    dir: string,
    nowMs?: number,
    options?: { retentionMs?: number; maxRounds?: number },
  ): number;
}

export interface PromptRepositoryPort {
  canonicalPromptPath(configDir: unknown, id: unknown): string;
  loopDir(configDir: unknown, id: unknown): string;
  jobPromptPath(userPromptsDir: unknown, name: unknown): string;
  promptFileExists(file: string): boolean;
  readPromptText(file: string): string;
  resolveLoopPrompt(file: string): LoopPrompt;
  validateLoopPrompt(input?: { id?: unknown; configDir?: unknown }): string | null;
  writeJobPromptFile(userPromptsDir: unknown, name: unknown, prompt: unknown): string;
}

export interface SteerRepositoryPort {
  pendingSteers(jobId: unknown): PendingSteer[];
  consumeSteers(jobId: unknown, seqs: unknown): number;
}

export interface NoticeTargetRepositoryPort {
  resolveNoticeTarget(
    config: unknown,
    input?: { channel?: unknown; thread?: unknown; state?: unknown },
  ): NoticeTarget;
}

export interface CommandFilePort {
  commandFilePath(dir: string, name: string): string;
  listCommandFiles(dir: string): string[];
  readCommandJson(file: string): CommandFile | null;
  removeCommandFile(file: string): void;
  writeCommandResult(file: string, result: unknown): void;
}

export interface AttachmentPort {
  expandAttachments(input: {
    prompt: string;
    attachments?: unknown[];
    includeText?: boolean;
  }): ExpandedAttachments;
}

export interface MediaPort {
  extractMedia(answer: unknown, options?: { maxBytes?: number }): MediaPayload;
}
