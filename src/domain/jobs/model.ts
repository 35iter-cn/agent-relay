import type { Job, JobInboundInput, JobKind, JobStatus, ReplyContext } from "../../ports/job.ts";

export const KINDS = new Set<JobKind>(["conversation", "scheduled", "wake", "loop"]);

export function kindOf(job: Pick<Job, "kind"> | null | undefined): JobKind {
  const kind = job?.kind;
  return kind && KINDS.has(kind) ? kind : "conversation";
}

export function isConversationCategory(job: Pick<Job, "kind"> | null | undefined): boolean {
  return kindOf(job) !== "loop";
}

export const FINISHED_STATUSES = new Set<JobStatus>(["done", "failed", "cancelled", "interrupted"]);

export function isFinished(job: Pick<Job, "status"> | null | undefined): boolean {
  return Boolean(job) && FINISHED_STATUSES.has(job!.status);
}

export interface JobSeqState {
  jobs?: Record<string, unknown>;
  meta?: { jobSeq?: number };
}

function highestJobSeq(state: JobSeqState): number {
  const existing = Object.keys(state.jobs ?? {})
    .map((id) => Number(String(id).replace(/^job-/, "")))
    .filter((value) => Number.isFinite(value));
  return Math.max(Number(state.meta?.jobSeq ?? 0), 0, ...existing);
}

export function createJob(state: JobSeqState, inbound: JobInboundInput & { key: string }, nowIso: () => string = () => new Date().toISOString()): Job {
  state.meta = state.meta ?? {};
  const seq = highestJobSeq(state) + 1;
  state.meta.jobSeq = seq;
  const at = nowIso();
  return {
    id: `job-${seq}`,
    key: inbound.key,
    session: inbound.session ?? null,
    noticeId: inbound.noticeId ?? null,
    status: "queued",
    /** Set once the round's terminal brought zero content frames and the retry was spent. */
    emptyRetryAt: null,
    inbound: {
      text: inbound.text,
      rootText: inbound.rootText ?? inbound.text,
      channel: inbound.channel ?? null,
      authorId: inbound.authorId ?? null,
      authorUsername: inbound.authorUsername ?? null,
      authorType: inbound.authorType ?? null,
      authorBotId: inbound.authorBotId ?? null,
      mentioned: Array.isArray(inbound.mentioned) ? inbound.mentioned : [],
      dedupeId: inbound.dedupeId,
      name: inbound.name ?? null,
      promptFile: inbound.promptFile ?? null,
      messageId: inbound.messageId ?? null,
      thread: inbound.thread ?? null,
      replyTo: inbound.replyTo ?? null,
      boundKey: inbound.boundKey ?? null,
      channelPost: inbound.channelPost ?? null,
      attachments: Array.isArray(inbound.attachments) ? inbound.attachments : [],
      botId: inbound.botId ?? null,
    },
    kind: inbound.kind ?? "conversation",
    chain: inbound.chain ?? 0,
    dueAt: inbound.dueAt ?? null,
    expiresAt: inbound.expiresAt ?? null,
    answer: null,
    parts: [],
    progress: null,
    lease: null,
    noticeSent: false,
    retriedBy: null,
    attempts: 1,
    createdAt: at,
    updatedAt: at,
    error: null,
  };
}

export function ctxOf(job: Job): ReplyContext {
  return {
    jobId: job.id,
    key: job.key,
    channel: job.inbound.channel,
    messageId: job.inbound.messageId,
    thread: job.inbound.thread,
    channelPost: job.inbound.channelPost,
    replyTo: job.inbound.replyTo ?? job.parts.at(-1)?.messageId ?? null,
    progress: job.progress,
    text: job.inbound.text,
    rootText: job.inbound.rootText,
    botId: job.inbound.botId ?? null,
  };
}
