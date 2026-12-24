export const iso = (ms: any): string | null => (Number(ms) > 0 ? new Date(Number(ms)).toISOString() : null);
export const rowId = (value: any): number => Number(String(value ?? "").replace(/^job-/, ""));

export function jobFromRow(db: any, row: any) {
  let key: string | null = row.key ?? null;
  if (!key && row.conversation_id) {
    key = db.query(`SELECT 'slack-' || replace(t.thread_ts, '.', '') || '-' || c.bot_id AS k
                      FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE c.id = ?`).get(row.conversation_id)?.k ?? null;
  }
  if (!key && row.target_loop_round_id) {
    const round = db.query("SELECT loop_id || '-r' || round AS k FROM loop_rounds WHERE id = ?").get(row.target_loop_round_id);
    key = round?.k ?? null;
  }
  const job: any = {
    id: `job-${row.id}`,
    key,
    session: row.session ?? key,
    conversationId: row.conversation_id ?? null,
    targetRoundId: row.target_loop_round_id ?? null,
    kind: row.kind,
    status: row.status,
    chain: row.chain,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    dueAt: iso(row.due_at),
    expiresAt: iso(row.expires_at),
    lateMs: row.late_ms,
    elapsedMs: row.elapsed_ms,
    answer: row.answer ?? undefined,
    emptyRetryAt: row.empty_retry_at ? iso(row.empty_retry_at) : null,
    progress: null,
    lease: null,
    deliveryFailedAt: row.delivery_failed_at ? iso(row.delivery_failed_at) : undefined,
    waitFor: row.wait_for ?? undefined,
    retryAt: row.retry_at ? iso(row.retry_at) : undefined,
    waitLoggedAt: row.wait_logged_at ? iso(row.wait_logged_at) : undefined,
    deliveryError: row.delivery_error ?? undefined,
    deliveryRetryAt: row.delivery_retry_at ? iso(row.delivery_retry_at) : undefined,
    noop: Boolean(row.noop),
    ephemeral: Boolean(row.ephemeral),
    auto: row.auto ?? undefined,
    noticeId: row.notice_id ? `ntc-${row.notice_id}` : null,
    noticeSent: Boolean(row.notice_sent),
    attempts: row.attempts,
    deliveryAttempts: row.delivery_attempts,
    error: row.error_text ?? null,
    ...(row.error_code ? { code: row.error_code } : {}),
    parts: db.query("SELECT * FROM job_parts WHERE job_id = ? ORDER BY seq").all(row.id).map((part: any) => ({
      i: part.seq, messageId: part.message_id === "" ? null : part.message_id, hash: part.hash, sentAt: iso(part.sent_at),
      ...(part.located ? { located: true } : {}),
      ...(part.uncertain_since != null ? { uncertainSince: part.uncertain_since } : {}),
      ...(part.kind ? { kind: part.kind } : {}),
    })),
    receipts: db.query("SELECT * FROM job_receipts WHERE job_id = ? ORDER BY seq").all(row.id).map((item: any) => ({
      channel: item.channel, messageId: item.message_id, at: iso(item.at),
      ...(item.name ? { name: item.name } : {}),
      ...(item.bot_id ? { botId: item.bot_id } : {}),
    })),
    steers: db.query("SELECT * FROM job_steers WHERE job_id = ? ORDER BY seq").all(row.id).map((item: any) => ({ ts: item.ts, messageId: item.message_id, at: iso(item.at), text: item.text, chars: item.chars, disposition: item.disposition, consumed: Boolean(item.consumed), kind: item.kind })),
    inbound: {
      key,
      session: key,
      text: row.text,
      rootText: row.root_text,
      channel: row.channel,
      thread: row.thread,
      replyTo: row.reply_to,
      messageId: row.message_id,
      authorId: row.author_id,
      authorUsername: row.author_username,
      authorType: row.author_type,
      authorBotId: row.author_bot_id,
      mentioned: row.mentioned ? JSON.parse(row.mentioned) : [],
      dedupeId: row.dedupe_id,
      name: row.name,
      botId: row.bot_id,
      promptFile: row.prompt_file ?? null,
      boundKey: row.bound_key ?? null,
      channelPost: row.channel_post ?? null,
      attachments: db.query("SELECT * FROM job_attachments WHERE job_id = ? ORDER BY seq").all(row.id).map((item: any) => ({
        ...(item.kind ? { kind: item.kind } : {}),
        path: item.path,
        ...(item.name ? { name: item.name } : {}),
        ...(item.mime ? { mime: item.mime } : {}),
      })),
    },
  };
  if (row.raw) job.raw = row.raw;
  if (row.cutoff_at) job.cutoffAt = iso(row.cutoff_at);
  if (row.cutoff_basis) job.cutoffBasis = row.cutoff_basis;
  if (row.auto_terminated) job.autoTerminated = row.auto_terminated;
  if (row.stall_cancelled) job.stallCancelled = true;
  if (row.merged_into) job.mergedInto = row.merged_into;
  if (row.turn_started_at) job.turnStartedAt = row.turn_started_at;
  if (row.last_activity_at) job.lastActivityAt = iso(row.last_activity_at);
  if (row.budget_ms != null) job.budgetMs = row.budget_ms;
  if (row.ask_declines) job.askDeclines = row.ask_declines;
  if (row.ask_declined_at) job.askDeclinedAt = iso(row.ask_declined_at);
  if (row.run_started_at != null) job.startedAt = row.run_started_at;
  const runtime = db.query("SELECT * FROM job_runtime WHERE job_id = ?").get(row.id);
  if (runtime) {
    if (runtime.pid != null || runtime.pid_start_ticks != null || runtime.pool_id != null || runtime.pool_session_id != null || runtime.started_at != null) {
      job.lease = { pid: runtime.pid, startTicks: runtime.pid_start_ticks, startedAt: runtime.started_at, poolId: runtime.pool_id, sessionId: runtime.pool_session_id, instanceId: runtime.instance_id };
    }
    const open = runtime.activity_open ? JSON.parse(runtime.activity_open) : null;
    if (runtime.activity_at != null || open) job.activity = { at: runtime.activity_at ?? runtime.started_at ?? Date.now(), open };
    if (runtime.instance_id) job.instanceId = runtime.instance_id;
    job.waitingFirstFrame = Boolean(runtime.waiting_first_frame);
    job.turnWaitingAt = runtime.turn_waiting_at;
    if (runtime.stall_at != null) job.stallNotifiedAt = iso(runtime.stall_at);
    if (runtime.stall_reason != null) job.stallReason = runtime.stall_reason;
    if (runtime.stall_silence_ms != null) job.stallSilenceMs = runtime.stall_silence_ms;
    if (runtime.stall_tool != null) job.stallTool = runtime.stall_tool;
    if (runtime.stall_running_ms != null) job.stallRunningMs = runtime.stall_running_ms;
    job.progress = runtime.progress_message_id ? { mode: runtime.progress_mode, messageId: runtime.progress_message_id, name: runtime.progress_name } : null;
    if (runtime.budget_noticed_at != null) job.budgetNoticedAt = iso(runtime.budget_noticed_at);
    if (runtime.budget_graced_at != null) job.budgetGracedAt = iso(runtime.budget_graced_at);
    if (runtime.budget_ends_at != null) job.budgetEndsAt = iso(runtime.budget_ends_at);
    if (runtime.budget_ended_at != null) job.budgetEndedAt = iso(runtime.budget_ended_at);
    if (runtime.loop_notice_at != null) job.loopNoticeAt = iso(runtime.loop_notice_at);
    if (runtime.loop_notice_count) job.loopNoticeCount = runtime.loop_notice_count;
    if (runtime.ask_restart) job.askRestart = true;
    if (runtime.loop_parked_at != null) job.loopParkedAt = iso(runtime.loop_parked_at);
    if (runtime.parked_round_minutes != null) job.parkedRoundMinutes = runtime.parked_round_minutes;
    if (runtime.cutoff_at != null && job.cutoffAt == null) job.cutoffAt = iso(runtime.cutoff_at);
    if (runtime.cutoff_basis != null && job.cutoffBasis == null) job.cutoffBasis = runtime.cutoff_basis;
    if (runtime.budget_ms != null && job.budgetMs == null) job.budgetMs = runtime.budget_ms;
    if (runtime.last_activity_at != null && job.lastActivityAt == null) job.lastActivityAt = iso(runtime.last_activity_at);
  }
  return job;
}

export function loopFromRow(row: any) {
  return {
    id: row.id,
    title: row.title ?? undefined,
    cron: row.cron,
    state: row.state,
    botId: row.bot_id ?? undefined,
    prompt: row.prompt ?? undefined,
    promptFile: row.prompt_file ?? null,
    promptInline: Boolean(row.prompt_inline),
    createdAt: iso(row.created_at),
    lastRunAt: iso(row.last_run_at),
    lastRunId: row.last_run_id,
    lastRound: row.last_round,
    lastOutcome: row.last_outcome,
    lastSkipAt: iso(row.last_skip_at),
    failStreak: row.fail_streak,
    lastMessageId: row.last_message_id ?? null,
  };
}

