import type {
  InboundAttachment,
  JobInboundInput,
  JobRecord,
  MediaPayload,
  PendingSteer,
} from "../../domain/jobs/types.ts";
import type { LoopRecord } from "../../domain/loops/types.ts";
import type { ConversationRecord } from "../../domain/threads/types.ts";
import type { Notice } from "../../domain/notices/types.ts";
import type { RestartRecord } from "../../domain/restart/types.ts";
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
  /** The reset path: every stored handle of this conversation goes cold at once. */
  blankAgentSessionsForConversation(conversationId: number): void;
  agentSessionIdFor(conversationId: number): string | null;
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
  roundId?: number | null;
  agentSessionId?: string | null;
  sessionFile?: string | null;
  trigger?: string | null;
  lateMs?: number | null;
  jobId?: string | null;
  key?: string | null;
  bot?: string | null;
  messageId?: string | null;
  outcome?: string | null;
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
  appendRound(loopId: string, entry: LoopRoundEntry): void;
  findRound(runId: string): LoopRoundEntry | null;
  listRounds(loopId: string, options?: { limit?: number }): LoopRoundEntry[];
  removeLoopHistory(loopId: string): void;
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

export interface JobStore {
  get(id: string): JobRecord | null;
  list(): JobRecord[];
  add(job: JobRecord): JobRecord;
  save(job: JobRecord): number;
  build(inbound: JobInboundInput, nowIso: () => string, overrides?: Partial<JobRecord>): JobRecord;
  queued(nowMs?: number): JobRecord[];
  queuedCount(): number;
  latestForKey(key: string): JobRecord | null;
  findByDedupe(key: string): JobRecord | null;
  findByName(name: string): JobRecord | null;
  delete(id: string): void;
}

export interface ConversationEnsureOptions {
  session?: string | null;
  rootText?: string | null;
  channel?: string | null;
  lastMsgTs?: string | null;
  messageId?: string | null;
  noticeId?: string | null;
  origin?: string;
  botId?: string | null;
}

export interface ConversationStore {
  get(key: string): ConversationRecord | null;
  ensure(key: string, opts?: ConversationEnsureOptions): ConversationRecord | null;
  save(entry: ConversationRecord): void;
  channelMap(): Record<string, { channel: string | null }>;
  prune(nowMs: number, retentionMs: number): { dropped: number; threads: number };
}

export interface LoopStore {
  get(id: string): LoopRecord | null;
  list(): LoopRecord[];
  add(loop: LoopRecord): LoopRecord | null;
  save(loop: LoopRecord): string;
  purge(loopId: string, jobIds?: string[]): void;
}

export interface BootNoticeRecord {
  bootId: string | null;
  at: string | null;
  noticeId: string | null;
}

export type MetaValue = string | number | boolean | object | null;

export interface MetaStore {
  get(key: string): string | null;
  set(key: string, value: MetaValue): void;
  bootNotice(): BootNoticeRecord | null;
  setBootNotice(boot: BootNoticeRecord | null): void;
  addRoundStamp(atMs: number): void;
  roundStamps(): string[];
}

export interface SeenStore {
  get(key: string): string | null;
  has(key: string): boolean;
  set(key: string, id: string): void;
  delete(key: string): void;
  prune(): void;
}

export interface NoticeRecord {
  id: string;
  platform: string;
  messageId: string | null;
  sentAt: string;
  botId?: string;
  code?: string;
  text: string;
  prompt: string;
}

export interface NoticeRepositoryPort {
  get(id: string): Notice | null;
  byMessageId(messageId: string): Notice | null;
  all(): Record<string, Notice>;
  match(replyIds?: string[] | null): Notice | null;
  insert(notice: Notice, sentAtMs: number): void;
  nextSeq(): number;
}

export interface RestartRepoOps {
  get(): RestartRecord | null;
  save(value: RestartRecord): void;
  set(value: RestartRecord): RestartRecord | null;
}
