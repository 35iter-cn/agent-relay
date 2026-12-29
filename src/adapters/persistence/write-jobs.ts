import type { JobRecord, JobReceipt, JobSteer } from "../../application/contracts/runtime.ts";
import type { SqlValue, SqliteDb } from "../../storage.ts";
import type { JobPart } from "../../domain/jobs/types.ts";

const DB_STATUSES = new Set([
  "scheduled",
  "queued",
  "running",
  "retrying",
  "answered",
  "done",
  "failed",
  "cancelled",
  "interrupted",
]);

const JOB_COLUMNS = [
  "id",
  "conversation_id",
  "kind",
  "status",
  "chain",
  "created_at",
  "updated_at",
  "due_at",
  "expires_at",
  "late_ms",
  "elapsed_ms",
  "channel",
  "thread",
  "reply_to",
  "message_id",
  "author_id",
  "author_username",
  "author_type",
  "author_bot_id",
  "mentioned",
  "dedupe_id",
  "name",
  "bot_id",
  "text",
  "root_text",
  "answer",
  "loop_output",
  "loop_round_status",
  "noop",
  "ephemeral",
  "auto",
  "notice_id",
  "notice_sent",
  "attempts",
  "delivery_attempts",
  "empty_retry_at",
  "delivery_failed_at",
  "retry_at",
  "delivery_error",
  "delivery_retry_at",
  "error_code",
  "error_text",
  "ask_declines",
  "ask_declined_at",
  "wait_for",
  "wait_logged_at",
  "key",
  "raw",
  "cutoff_at",
  "cutoff_basis",
  "auto_terminated",
  "stall_cancelled",
  "merged_into",
  "turn_started_at",
  "channel_post",
  "last_activity_at",
  "prompt_file",
  "bound_key",
  "session",
  "run_started_at",
  "agent_session_id",
];

const ms = (value: unknown): number | null => {
  const at = Date.parse(String(value ?? ""));
  return Number.isFinite(at) ? at : null;
};
const opt = (value: unknown): string | null => (value == null ? null : String(value));
const noticeSeq = (value: unknown): number | null => {
  if (value == null || value === "") return null;
  const n = Number(String(value).replace(/^ntc-/, ""));
  return Number.isFinite(n) ? n : null;
};
/** The Slack bot lives in the key suffix; split it out of the key when inbound carries no botId. */
const botFromKey = (key: unknown): string | null =>
  /^slack-\d+-([a-z][a-z0-9-]*)$/.exec(String(key ?? ""))?.[1] ?? null;

/** In-memory job object → one row. Idempotent: repeated saves under the same id only update mutable columns. */

export function saveJob(
  db: SqliteDb,
  job: JobRecord,
  {
    conversationId = null,
    targetRoundId = null,
    agentSessionId,
  }: {
    conversationId?: number | null;
    targetRoundId?: number | null;
    agentSessionId?: string | null;
  } = {},
): number {
  const id = Number(String(job.id ?? "").replace(/^job-/, ""));
  if (!Number.isFinite(id)) throw new Error(`saveJob: bad id ${job?.id}`);
  // This round hasn't ended yet (retrying / answered): the row keeps its last legal status until a terminal state arrives
  if (!DB_STATUSES.has(String(job.status ?? ""))) return id;
  const inbound = job.inbound ?? {};
  const row: Record<string, SqlValue> = {
    id,
    conversation_id: conversationId,
    kind: job.kind ?? "conversation",
    status: job.status ?? "queued",
    chain: Number(job.chain ?? 0),
    created_at: ms(job.createdAt) ?? Date.now(),
    updated_at: ms(job.updatedAt) ?? Date.now(),
    due_at: ms(job.dueAt),
    expires_at: ms(job.expiresAt),
    late_ms: job.lateMs ?? null,
    elapsed_ms: job.elapsedMs ?? null,
    channel: opt(inbound.channel),
    thread: opt(inbound.thread),
    reply_to: opt(inbound.replyTo),
    message_id: opt(inbound.messageId),
    author_id: opt(inbound.authorId),
    author_username: opt(inbound.authorUsername),
    author_type: opt(inbound.authorType),
    author_bot_id: opt(inbound.authorBotId),
    mentioned:
      Array.isArray(inbound.mentioned) && inbound.mentioned.length
        ? JSON.stringify(inbound.mentioned)
        : null,
    dedupe_id: String(inbound.dedupeId ?? job.id),
    name: opt(inbound.name),
    bot_id: opt(inbound.botId ?? job.botId) ?? botFromKey(job.key),
    text: String(inbound.text ?? job.text ?? ""),
    root_text: String(inbound.rootText ?? job.rootText ?? inbound.text ?? ""),
    answer: opt(job.answer),
    loop_output: opt(job.loopOutput),
    loop_round_status: opt(job.loopRoundStatus),
    noop: job.noop ? 1 : 0,
    ephemeral: job.ephemeral ? 1 : 0,
    auto: opt(job.auto),
    notice_id: noticeSeq(job.noticeId),
    notice_sent: job.noticeSent ? 1 : 0,
    attempts: Number(job.attempts ?? 1),
    delivery_attempts: Number(job.deliveryAttempts ?? 0),
    empty_retry_at: ms(job.emptyRetryAt),
    delivery_failed_at: ms(job.deliveryFailedAt),
    retry_at: ms(job.retryAt),
    delivery_error: opt(job.deliveryError),
    delivery_retry_at: ms(job.deliveryRetryAt),
    error_code: opt(job.code),
    error_text: opt(job.error),
    ask_declines: Number(job.askDeclines ?? 0),
    ask_declined_at: ms(job.askDeclinedAt),
    wait_for: opt(job.waitFor),
    wait_logged_at: ms(job.waitLoggedAt),
    key: opt(job.key),
    raw: opt(job.raw),
    cutoff_at: ms(job.cutoffAt),
    cutoff_basis: opt(job.cutoffBasis),
    auto_terminated: opt(job.autoTerminated),
    stall_cancelled: job.stallCancelled ? 1 : 0,
    merged_into: opt(job.mergedInto),
    turn_started_at:
      typeof job.turnStartedAt === "number" ? job.turnStartedAt : ms(job.turnStartedAt),
    channel_post: opt(inbound.channelPost ?? job.channelPost),
    last_activity_at: ms(job.lastActivityAt),
    prompt_file: opt(inbound.promptFile ?? job.promptFile),
    bound_key: opt(inbound.boundKey ?? job.boundKey),
    session: opt(job.session ?? job.key),
    run_started_at: Number.isFinite(Number(job.startedAt)) ? Number(job.startedAt) : null,
    target_loop_round_id: targetRoundId,
  };
  // Foreign keys not passed this time keep the db's values. Must read before the INSERT: the CHECK
  // evaluates during the UPSERT's insert phase, so relying on COALESCE in DO UPDATE is too late.
  const held = db
    .query("SELECT conversation_id, target_loop_round_id, agent_session_id FROM jobs WHERE id = ?")
    .get(id);
  row.conversation_id =
    conversationId ?? (held?.conversation_id == null ? null : Number(held.conversation_id));
  row.target_loop_round_id =
    targetRoundId ??
    (held?.target_loop_round_id == null ? null : Number(held.target_loop_round_id));
  row.agent_session_id =
    agentSessionId === undefined
      ? held?.agent_session_id == null
        ? null
        : String(held.agent_session_id)
      : opt(agentSessionId);
  const columns = JOB_COLUMNS.concat(["target_loop_round_id"]);
  const updates = columns
    .filter((name) => name !== "id")
    .map((name) => `${name} = excluded.${name}`);
  db.query(
    `INSERT INTO jobs (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})
     ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")}`,
  ).run(...columns.map((name) => row[name] ?? null));
  if (Array.isArray(job.parts)) {
    db.query("DELETE FROM job_parts WHERE job_id = ?").run(id);
    const insert = db.prepare(
      "INSERT INTO job_parts (job_id,seq,message_id,hash,sent_at,located,uncertain_since,kind) VALUES (?,?,?,?,?,?,?,?)",
    );
    for (const item of job.parts as JobPart[]) {
      insert.run(
        id,
        Number(item.i ?? 0),
        String(item.messageId ?? ""),
        item.hash ?? null,
        ms(item.sentAt),
        item.located ? 1 : 0,
        Number.isFinite(Number(item.uncertainSince)) ? Number(item.uncertainSince) : null,
        opt(item.kind),
      );
    }
  }
  if (Array.isArray(job.receipts)) {
    db.query("DELETE FROM job_receipts WHERE job_id = ?").run(id);
    const insertReceipt = db.prepare(
      "INSERT INTO job_receipts (job_id,seq,channel,message_id,at,name,bot_id) VALUES (?,?,?,?,?,?,?)",
    );
    job.receipts.forEach((item: JobReceipt, seq: number) => {
      insertReceipt.run(
        id,
        seq,
        opt(item.channel),
        opt(item.messageId),
        ms(item.at),
        opt(item.name),
        opt(item.botId),
      );
    });
  }
  saveJobRuntime(db, job);
  // Inbound attachments: rewritten wholesale, same shape as job_parts. mime is not stored (the table
  // has no such column) — kind=image plus the extension is enough to rebuild on read (expandAttachments infers it).
  db.query("DELETE FROM job_attachments WHERE job_id = ?").run(id);
  const insertAttachment = db.prepare(
    "INSERT INTO job_attachments (job_id,seq,kind,path,name,mime) VALUES (?,?,?,?,?,?)",
  );
  (Array.isArray(inbound.attachments) ? inbound.attachments : []).forEach(
    (raw: unknown, seq: number) => {
      if (!raw || typeof raw !== "object") return;
      const file = raw as { path?: unknown; kind?: unknown; name?: unknown; mime?: unknown };
      if (!file.path) return;
      insertAttachment.run(
        id,
        seq,
        opt(file.kind),
        String(file.path),
        opt(file.name),
        opt(file.mime),
      );
    },
  );
  // Words inserted during a round: rewritten wholesale. A steer only has single-digit rows, so
  // DELETE + INSERT is simpler than diffing by seq and leaves no leftover rows from the previous
  // round. The `job-` prefix has already been stripped here.
  db.query("DELETE FROM job_steers WHERE job_id = ?").run(id);
  const insertSteer = db.prepare(
    "INSERT INTO job_steers (job_id,seq,ts,message_id,at,text,chars,disposition,consumed,kind) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  (job.steers ?? []).forEach((item: JobSteer, seq: number) => {
    const text = String(item.text ?? "");
    insertSteer.run(
      id,
      seq,
      opt(item.ts),
      opt(item.messageId),
      ms(item.at),
      text,
      Number(item.chars ?? text.length),
      opt(item.disposition),
      item.consumed ? 1 : 0,
      opt(item.kind),
    );
  });
  return id;
}

/**
 * A round has consumed these interrupts: only `consumed` is flipped, body and order stay.
 * Located by (job, seq), no wholesale rewrite — other rows shouldn't move because of one consumption.
 */

/** The only writers of jobs.agent_session_id besides the creation stamp: report-time correction and the reset blank. */
export function setJobAgentSession(db: SqliteDb, jobId: unknown, sessionId: unknown): boolean {
  const id = Number(String(jobId ?? "").replace(/^job-/, ""));
  if (!Number.isFinite(id)) return false;
  const value = sessionId == null ? null : String(sessionId);
  const result = db.query("UPDATE jobs SET agent_session_id = ? WHERE id = ?").run(value, id);
  return result.changes === 1;
}

export function consumeSteers(db: SqliteDb, jobId: unknown, seqs: unknown): number {
  if (!Array.isArray(seqs) || !seqs.length) return 0;
  const id = Number(String(jobId ?? "").replace(/^job-/, ""));
  if (!Number.isFinite(id)) return 0;
  const update = db.prepare("UPDATE job_steers SET consumed = 1 WHERE job_id = ? AND seq = ?");
  let changed = 0;
  for (const seq of seqs as unknown[]) changed += update.run(id, Number(seq)).changes;
  return changed;
}

/**
 * A loop round's row. `(loop_id, round)` is the unique key; reopening the same round only updates
 * job_id — the job may be gone after the round was cleaned up, and the next round won't write the same (loop_id, round).
 */

interface JobProgressView {
  mode?: unknown;
  messageId?: unknown;
  name?: unknown;
}

export function saveJobRuntime(db: SqliteDb, job: JobRecord): void {
  const id = Number(String(job?.id ?? "").replace(/^job-/, ""));
  if (!Number.isFinite(id)) return;
  const lease = job.lease;
  const activity = job.activity;
  const progress = (job.progress ?? null) as JobProgressView | null;
  const runtime: Record<string, SqlValue> = {
    instance_id: String(lease?.instanceId ?? job.instanceId ?? "unknown"),
    pid: lease?.pid ?? null,
    pid_start_ticks: lease?.startTicks ?? null,
    pool_id: lease?.poolId ?? null,
    pool_session_id: lease?.sessionId ?? null,
    started_at: lease?.startedAt ?? null,
    activity_at: activity
      ? Number.isFinite(Number(activity.at))
        ? Number(activity.at)
        : ms(activity.at)
      : null,
    activity_open: activity?.open ? JSON.stringify(activity.open) : null,
    turn_waiting_at: Number.isFinite(Number(job.turnWaitingAt)) ? Number(job.turnWaitingAt) : null,
    waiting_first_frame: job.waitingFirstFrame ? 1 : 0,
    progress_mode: opt(progress?.mode),
    progress_message_id: opt(progress?.messageId),
    progress_name: opt(progress?.name),
    stall_at: ms(job.stallNotifiedAt),
    stall_silence_ms: Number.isFinite(Number(job.stallSilenceMs))
      ? Number(job.stallSilenceMs)
      : null,
    stall_reason: opt(job.stallReason),
    stall_tool: opt(job.stallTool),
    stall_running_ms: Number.isFinite(Number(job.stallRunningMs))
      ? Number(job.stallRunningMs)
      : null,
    loop_notice_at: ms(job.loopNoticeAt),
    loop_notice_count: Number(job.loopNoticeCount ?? 0),
    ask_restart: job.askRestart ? 1 : 0,
    loop_parked_at: ms(job.loopParkedAt),
    parked_round_minutes: Number.isFinite(Number(job.parkedRoundMinutes))
      ? Number(job.parkedRoundMinutes)
      : null,
    cutoff_at: ms(job.cutoffAt),
    cutoff_basis: opt(job.cutoffBasis),
    last_activity_at: ms(job.lastActivityAt),
  };
  const columns = Object.keys(runtime);
  const updates = columns
    .filter((name) => name !== "job_id")
    .map((name) => `${name} = excluded.${name}`);
  db.query(
    `INSERT INTO job_runtime (job_id,${columns.join(",")}) VALUES (?,${columns.map(() => "?").join(",")})
     ON CONFLICT(job_id) DO UPDATE SET ${updates.join(", ")}`,
  ).run(id, ...columns.map((name) => runtime[name] ?? null));
}
