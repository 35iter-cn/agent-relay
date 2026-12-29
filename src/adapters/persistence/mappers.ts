import type {
  JobInboundRecord,
  JobRecord,
  LoopRecord,
  ToolActivity,
} from "../../application/contracts/runtime.ts";
import type { DbRow, SqliteDb, SqlValue } from "../../storage.ts";
import type { JobKind, JobPart, JobStatus } from "../../domain/jobs/types.ts";
import type { LoopState } from "../../domain/loops/types.ts";

const text = (value: SqlValue | undefined): string => (value == null ? "" : String(value));
const textOrNull = (value: SqlValue | undefined): string | null =>
  value == null ? null : String(value);
const num = (value: SqlValue | undefined): number => Number(value ?? 0);
const numOrNull = (value: SqlValue | undefined): number | null =>
  value == null ? null : Number(value);

export const iso = (ms: unknown): string | null =>
  Number(ms) > 0 ? new Date(Number(ms)).toISOString() : null;
export const rowId = (value: unknown): number => Number(String(value ?? "").replace(/^job-/, ""));

export function jobFromRow(db: SqliteDb, row: DbRow): JobRecord {
  let key: string | null = textOrNull(row.key);
  if (!key && row.conversation_id) {
    key = textOrNull(
      db
        .query(`SELECT 'slack-' || replace(t.thread_ts, '.', '') || '-' || c.bot_id AS k
                      FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE c.id = ?`)
        .get(num(row.conversation_id))?.k,
    );
  }
  if (!key && row.target_loop_round_id) {
    const round = db
      .query("SELECT loop_id || '-r' || round AS k FROM loop_rounds WHERE id = ?")
      .get(num(row.target_loop_round_id));
    key = textOrNull(round?.k);
  }
  const jobKey = key ?? "";
  const parts: JobPart[] = db
    .query("SELECT * FROM job_parts WHERE job_id = ? ORDER BY seq")
    .all(num(row.id))
    .map((part) => ({
      i: num(part.seq),
      messageId: part.message_id === "" || part.message_id == null ? null : String(part.message_id),
      ...(part.hash == null ? {} : { hash: String(part.hash) }),
      sentAt: iso(part.sent_at) ?? undefined,
      ...(part.located ? { located: true } : {}),
      ...(part.uncertain_since != null ? { uncertainSince: num(part.uncertain_since) } : {}),
      ...(part.kind ? { kind: String(part.kind) } : {}),
    }));
  const receipts = db
    .query("SELECT * FROM job_receipts WHERE job_id = ? ORDER BY seq")
    .all(num(row.id))
    .map((item) => ({
      channel: textOrNull(item.channel),
      messageId: textOrNull(item.message_id),
      at: iso(item.at),
      ...(item.name ? { name: String(item.name) } : {}),
      ...(item.bot_id ? { botId: String(item.bot_id) } : {}),
    }));
  const steers = db
    .query("SELECT * FROM job_steers WHERE job_id = ? ORDER BY seq")
    .all(num(row.id))
    .map((item) => ({
      ts: typeof item.ts === "number" ? item.ts : text(item.ts),
      messageId: textOrNull(item.message_id),
      at: iso(item.at),
      text: text(item.text),
      chars: num(item.chars),
      disposition: text(item.disposition),
      consumed: Boolean(item.consumed),
      kind: item.kind == null ? undefined : String(item.kind),
    }));
  const inbound: JobInboundRecord = {
    key: jobKey,
    session: key,
    noticeId: row.notice_id ? `ntc-${row.notice_id}` : null,
    text: text(row.text),
    rootText: text(row.root_text ?? row.text),
    channel: textOrNull(row.channel),
    thread: textOrNull(row.thread),
    replyTo: textOrNull(row.reply_to),
    messageId: textOrNull(row.message_id),
    authorId: textOrNull(row.author_id),
    authorUsername: textOrNull(row.author_username),
    authorType: textOrNull(row.author_type),
    authorBotId: textOrNull(row.author_bot_id),
    mentioned: row.mentioned ? (JSON.parse(String(row.mentioned)) as string[]) : [],
    dedupeId: text(row.dedupe_id),
    name: textOrNull(row.name),
    botId: textOrNull(row.bot_id),
    promptFile: textOrNull(row.prompt_file),
    boundKey: textOrNull(row.bound_key),
    channelPost: textOrNull(row.channel_post),
    attachments: db
      .query("SELECT * FROM job_attachments WHERE job_id = ? ORDER BY seq")
      .all(num(row.id))
      .map((item) => ({
        ...(item.kind ? { kind: String(item.kind) } : {}),
        path: text(item.path),
        ...(item.name ? { name: String(item.name) } : {}),
        ...(item.mime ? { mime: String(item.mime) } : {}),
      })),
  };
  const job: JobRecord = {
    id: `job-${row.id}`,
    key: jobKey,
    session: row.session == null ? key : String(row.session),
    noticeId: row.notice_id ? `ntc-${row.notice_id}` : null,
    kind: text(row.kind) as JobKind,
    status: text(row.status) as JobStatus,
    chain: num(row.chain),
    retriedBy: null,
    createdAt: iso(row.created_at) ?? "",
    updatedAt: iso(row.updated_at) ?? "",
    dueAt: iso(row.due_at),
    expiresAt: iso(row.expires_at),
    lateMs: numOrNull(row.late_ms),
    elapsedMs: numOrNull(row.elapsed_ms),
    answer: row.answer == null ? undefined : String(row.answer),
    emptyRetryAt: row.empty_retry_at ? iso(row.empty_retry_at) : null,
    progress: null,
    lease: null,
    deliveryFailedAt: row.delivery_failed_at ? iso(row.delivery_failed_at) : undefined,
    waitFor: row.wait_for == null ? undefined : String(row.wait_for),
    retryAt: row.retry_at ? iso(row.retry_at) : undefined,
    waitLoggedAt: row.wait_logged_at ? iso(row.wait_logged_at) : undefined,
    deliveryError: row.delivery_error == null ? undefined : String(row.delivery_error),
    deliveryRetryAt: row.delivery_retry_at ? iso(row.delivery_retry_at) : undefined,
    noop: Boolean(row.noop),
    ephemeral: Boolean(row.ephemeral),
    auto: typeof row.auto === "string" || typeof row.auto === "number" ? row.auto : undefined,
    noticeSent: Boolean(row.notice_sent),
    attempts: num(row.attempts),
    deliveryAttempts: num(row.delivery_attempts),
    error: row.error_text == null ? null : String(row.error_text),
    ...(row.error_code ? { code: String(row.error_code) } : {}),
    parts,
    receipts,
    steers,
    inbound,
    conversationId: numOrNull(row.conversation_id),
    targetRoundId: numOrNull(row.target_loop_round_id),
    ...(row.raw ? { raw: String(row.raw) } : {}),
    ...(row.cutoff_at ? { cutoffAt: iso(row.cutoff_at) } : {}),
    ...(row.cutoff_basis ? { cutoffBasis: String(row.cutoff_basis) } : {}),
    ...(row.auto_terminated ? { autoTerminated: String(row.auto_terminated) } : {}),
    ...(row.stall_cancelled ? { stallCancelled: true } : {}),
    ...(row.merged_into ? { mergedInto: String(row.merged_into) } : {}),
    ...(row.turn_started_at ? { turnStartedAt: num(row.turn_started_at) } : {}),
    ...(row.last_activity_at ? { lastActivityAt: iso(row.last_activity_at) } : {}),
    ...(row.ask_declines ? { askDeclines: num(row.ask_declines) } : {}),
    ...(row.ask_declined_at ? { askDeclinedAt: iso(row.ask_declined_at) } : {}),
    ...(row.run_started_at != null ? { startedAt: num(row.run_started_at) } : {}),
    ...(row.agent_session_id ? { agentSessionId: String(row.agent_session_id) } : {}),
  };
  if (job.kind === "loop") {
    const parsed = /^(.*)-r(\d+)$/.exec(jobKey);
    const byId = db
      .query(
        "SELECT r.*, l.id AS loop_id_join, l.title AS loop_title, l.bot_id AS loop_bot_id FROM loop_rounds r JOIN loops l ON l.id = r.loop_id WHERE r.job_id = ?",
      )
      .get(num(row.id));
    const round =
      byId ??
      (parsed
        ? (db
            .query("SELECT * FROM loop_rounds WHERE loop_id = ? AND round = ?")
            .get(parsed[1], Number(parsed[2])) ?? null)
        : null);
    const loopRow = byId
      ? {
          id: byId.loop_id_join,
          title: byId.loop_title,
          bot_id: byId.loop_bot_id,
        }
      : parsed
        ? db.query("SELECT * FROM loops WHERE id = ?").get(parsed[1])
        : null;
    if (round && loopRow) {
      job.loop = {
        id: String(loopRow.id),
        title: loopRow.title == null ? null : String(loopRow.title),
        round: Number(round.round ?? 0),
        prompt: "",
        promptFile: "",
        dir: "",
        last: round.last_line == null ? "" : String(round.last_line),
        trigger: round.trigger == null ? "tick" : String(round.trigger),
        lateMs: Number(round.late_ms ?? 0),
        botId: job.inbound?.botId ?? (loopRow.bot_id == null ? undefined : String(loopRow.bot_id)),
      };
    }
  }
  const runtime = db.query("SELECT * FROM job_runtime WHERE job_id = ?").get(num(row.id));
  if (runtime) {
    if (
      runtime.pid != null ||
      runtime.pid_start_ticks != null ||
      runtime.pool_id != null ||
      runtime.pool_session_id != null ||
      runtime.started_at != null
    ) {
      job.lease = {
        pid: numOrNull(runtime.pid),
        startTicks: textOrNull(runtime.pid_start_ticks),
        startedAt: numOrNull(runtime.started_at),
        poolId: textOrNull(runtime.pool_id),
        sessionId: textOrNull(runtime.pool_session_id),
        instanceId: textOrNull(runtime.instance_id),
      };
    }
    const open = runtime.activity_open
      ? (JSON.parse(String(runtime.activity_open)) as ToolActivity | null)
      : null;
    if (runtime.activity_at != null || open) {
      job.activity = {
        at:
          runtime.activity_at == null
            ? (numOrNull(runtime.started_at) ?? Date.now())
            : num(runtime.activity_at),
        open,
      };
    }
    if (runtime.instance_id) job.instanceId = String(runtime.instance_id);
    job.waitingFirstFrame = Boolean(runtime.waiting_first_frame);
    job.turnWaitingAt = numOrNull(runtime.turn_waiting_at);
    if (runtime.stall_at != null) job.stallNotifiedAt = iso(runtime.stall_at);
    if (runtime.stall_reason != null) job.stallReason = String(runtime.stall_reason);
    if (runtime.stall_silence_ms != null) job.stallSilenceMs = num(runtime.stall_silence_ms);
    if (runtime.stall_tool != null) job.stallTool = String(runtime.stall_tool);
    if (runtime.stall_running_ms != null) job.stallRunningMs = num(runtime.stall_running_ms);
    job.progress = runtime.progress_message_id
      ? {
          mode: runtime.progress_mode,
          messageId: runtime.progress_message_id,
          name: runtime.progress_name,
        }
      : null;
    if (runtime.loop_notice_at != null) job.loopNoticeAt = iso(runtime.loop_notice_at);
    if (runtime.loop_notice_count) job.loopNoticeCount = num(runtime.loop_notice_count);
    if (runtime.ask_restart) job.askRestart = true;
    if (runtime.loop_parked_at != null) job.loopParkedAt = iso(runtime.loop_parked_at);
    if (runtime.parked_round_minutes != null)
      job.parkedRoundMinutes = num(runtime.parked_round_minutes);
    if (runtime.cutoff_at != null && job.cutoffAt == null) job.cutoffAt = iso(runtime.cutoff_at);
    if (runtime.cutoff_basis != null && job.cutoffBasis == null)
      job.cutoffBasis = String(runtime.cutoff_basis);
    if (runtime.last_activity_at != null && job.lastActivityAt == null)
      job.lastActivityAt = iso(runtime.last_activity_at);
  }
  return job;
}

export function loopFromRow(row: DbRow): LoopRecord {
  return {
    id: text(row.id),
    title: textOrNull(row.title),
    cron: text(row.cron),
    state: text(row.state) as LoopState,
    botId: textOrNull(row.bot_id),
    prompt: textOrNull(row.prompt),
    promptFile: textOrNull(row.prompt_file),
    promptInline: Boolean(row.prompt_inline),
    createdAt: iso(row.created_at) ?? "",
    lastRunAt: iso(row.last_run_at),
    lastRunId: textOrNull(row.last_run_id),
    lastRound: num(row.last_round),
    lastOutcome: textOrNull(row.last_outcome),
    lastSkipAt: iso(row.last_skip_at),
    failStreak: num(row.fail_streak),
    lastMessageId: textOrNull(row.last_message_id),
  };
}
