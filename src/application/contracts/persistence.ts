import type { InboundAttachment, JobRecord, MediaPayload } from "../../domain/jobs/types.ts";
import type { LoopRecord } from "../../domain/loops/types.ts";
import type { PendingSteer } from "./runtime.ts";
import type {
  CommandFile,
  ConversationRow,
  ConvStateLike,
  LoopPrompt,
  NoticeTarget,
  RowAddress,
  SavedSoul,
  SoulRow,
  RoundRow,
  ExpandedAttachments,
} from "./types.ts";
import type { RelayConfig } from "./config.ts";

export interface AddressRepository {
  addressSlot(
    key: string,
    job?: Pick<JobRecord, "conversationId" | "targetRoundId"> | null,
  ): string;
  addressOfJob(
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null | undefined,
  ): RowAddress | null;
  jobAddress(
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null | undefined,
    key: string | null | undefined,
  ): RowAddress | null;
  addressBusy(
    address: RowAddress | null | undefined,
    options?: { excludeJobId?: number | null },
  ): boolean;
  roundIdFor(loopId: string, round?: number): number | null;
}

export interface ConversationRepositoryPort {
  conversationById(id: number): ConversationRow | null;
  conversationIdForKey(key: string): number | null;
  threadTsForConversation(threadId: number): string | null;
  latestJobSender(
    conversationId: number,
  ): { author_type?: string | null; bot_id?: string | null } | null;
  lastTurnEndedAt(
    conversationId: number,
    options?: { excludeJobId?: number | null },
  ): number | null;
  clearResetPending(conversationId: number): void;
  conversationNeedsReset(conversationId: number): boolean;
  setAgentSession(conversationId: number, sessionId: string | null): boolean;
}

export interface SoulRepositoryPort {
  conversationSoulId(conversationId: number): number | null;
  conversationsUsingSoul(soulId: number): Array<{ id: number }>;
  deleteSoul(id: number): boolean;
  listSouls(): SoulRow[];
  markSoulChanged(soulId: number): number[];
  requestConversationReset(conversationId: number): boolean;
  setConversationSoul(conversationId: number, soulId: number | null): boolean;
  soulByName(name: string): SoulRow | null;
  soulForConversation(conversationId: number): SoulRow | null;
  upsertSoul(input: {
    name: string;
    content: string;
    createdBy?: string | null;
    at?: number;
  }): SavedSoul;
}

export interface LoopRoundEntry {
  runId?: string;
  at?: string;
  loopId?: string;
  round?: number;
  trigger?: string;
  lateMs?: number;
  jobId?: string;
  key?: string;
  bot?: string | null;
  messageId?: string | null;
  outcome?: string;
  error?: string | null;
  output?: string;
}

export interface LoopRepositoryPort {
  ensure(loop: LoopRecord, at?: number): void;
  touch(input: { loopId: string; round: number; runId: string; at?: number }): void;
  rememberRound(input: {
    loopId: string;
    round: number;
    jobId: string;
    sessionId?: string | null;
    startedAt?: number;
    trigger?: string | null;
    lateMs?: number | null;
  }): number;
  roundFor(loopId: string, round: number): RoundRow | null;
  roundById(id: number): RoundRow | null;
  attachRoundThread(input: {
    loopId: string;
    round?: number;
    messageTs?: string | null;
    channel?: string | null;
    at?: number;
  }): number | null;
}

export interface LoopHistoryPort {
  appendRound(dir: string, loopId: string, entry: LoopRoundEntry): void;
  removeLoopHistory(dir: string, loopId: string): void;
  pruneHistory(
    dir: string,
    nowMs?: number,
    options?: { retentionMs?: number; maxRounds?: number },
  ): number;
}

export interface PromptRepositoryPort {
  canonicalPromptPath(configDir: string, id: string): string;
  loopDir(configDir: string, id: string): string;
  jobPromptPath(userPromptsDir: string, name: string): string;
  promptFileExists(file: string): boolean;
  readPromptText(file: string): string;
  resolveLoopPrompt(file: string): LoopPrompt;
  validateLoopPrompt(input?: { id?: string; configDir?: string }): string | null;
  writeJobPromptFile(userPromptsDir: string, name: string, prompt: string): string;
}

export interface SteerRepositoryPort {
  pendingSteers(jobId: string): PendingSteer[];
  consumeSteers(jobId: string, seqs: number[]): number;
}

export interface NoticeTargetRepositoryPort {
  resolveNoticeTarget(
    config: Pick<RelayConfig, "groups" | "configDir"> | null | undefined,
    input?: { channel?: string; thread?: string | null; state?: ConvStateLike | null },
  ): NoticeTarget;
}

export interface CommandFilePort {
  commandFilePath(dir: string, name: string): string;
  listCommandFiles(dir: string): string[];
  readCommandJson(file: string): CommandFile | null;
  removeCommandFile(file: string): void;
  writeCommandResult(file: string, result: object): void;
}

export interface AttachmentPort {
  expandAttachments(input: {
    prompt: string;
    attachments?: InboundAttachment[];
    includeText?: boolean;
  }): ExpandedAttachments;
}

export interface MediaPort {
  extractMedia(answer: string, options?: { maxBytes?: number }): MediaPayload;
}
