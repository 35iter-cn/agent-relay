/** SQLite is the only source of truth: every repository write is a row operation. */

import type { Job, JobStatus } from "../../domain/jobs/types.ts";
import type { Loop, LoopRound } from "../../domain/loops/types.ts";
import type { Notice } from "../../domain/notices/types.ts";

export interface JobAddress {
  conversationId?: number | null;
  loopRoundId?: number | null;
}

export interface JobRepository {
  save(job: Job, address?: JobAddress): string;
  byId(rowId: string): Job | null;
  queued(nowMs?: number): Job[];
  busy(address: JobAddress, excludeJobId?: string | null): boolean;
  pendingSteers(jobId: string): unknown[];
  consumeSteers(jobId: string, seqs: number[]): number;
  lastTurnEndedAt(conversationId: number, excludeJobId?: string | null): number | null;
  nameTaken(name: string): boolean;
  openRoundJob(lastRunId: string): Job | null;
  setStatus(jobId: string, status: JobStatus): void;
  prune(nowMs: number, opts?: { jobRetentionMs?: number; maxJobs?: number }): number;
}

export interface ConversationRow {
  id: number;
  threadId: number;
  botId: string;
  agentSessionId: string | null;
  channel: string | null;
  key: string | null;
  soulId: number | null;
  resetPending: boolean;
}

export interface ConversationRepository {
  ensureThread(input: {
    threadTs?: string | null;
    channel?: string | null;
    origin?: string;
    rootText?: string | null;
    at?: number;
  }): number;
  ensureConversation(input: {
    threadId?: number | null;
    botId?: string | null;
    at?: number;
  }): number;
  remember(
    job: Job,
    opts?: { origin?: string },
  ): { threadId: number; conversationId: number } | null;
  setAgentSession(conversationId: number, sessionId: string): boolean;
  byId(id: number): ConversationRow | null;
  forThread(threadTs: string, botId: string): ConversationRow | null;
  idForKey(key: string): number | null;
  touchThread(threadId: number, at?: number): void;
  needsReset(conversationId: number): boolean;
  requestReset(conversationId: number): boolean;
  clearReset(conversationId: number): void;
}

export interface LoopRepository {
  save(loop: Loop): string;
  byId(id: string): Loop | null;
  touch(input: { loopId: string; round: number; runId?: string | null; at?: number }): void;
  purge(loopId: string, jobIds?: string[]): void;
  roundFor(loopId: string, round: number): LoopRound | null;
  roundById(id: number): LoopRound | null;
  rememberRound(input: {
    loopId: string;
    round: number;
    jobId?: string | null;
    sessionId?: string | null;
    startedAt?: number;
  }): number;
  attachRoundThread(input: {
    loopId: string;
    round: number;
    messageTs: string;
    channel?: string | null;
    at?: number;
  }): number | null;
}

export interface NoticeRepository {
  insert(notice: Notice, sentAtMs: number): void;
  byMessageId(messageId: string): Notice | null;
  all(): Notice[];
}

export interface MetaRepository {
  get(key: string): string | null;
  set(key: string, value: string): void;
  nextSeq(key: string): number;
}

export type { LoopRound };
