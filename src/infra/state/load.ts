/**
 * Rebuilds the in-memory state object from the db at startup.
 *
 * Row identity (conversation_id / target_loop_round_id) is the address; `slack-…` / `{loop}-rN`
 * only project into display keys. Once the read side has migrated, keys are left for logs and CLI alone.
 */
const iso = (ms: any): string | null => (Number(ms) > 0 ? new Date(Number(ms)).toISOString() : null);
const keyOfThread = (threadTs: any, botId: any): string => `slack-${String(threadTs).replaceAll(".", "")}-${botId}`;

export function loadState(db: any): any {
  const state: any = { cursor: null, seen: {}, convs: {}, threadSpeak: {}, alerts: {}, jobs: {}, inbox: [], notices: {}, loops: {}, meta: {} };

  const convs: Record<string, any> = {};
  for (const row of db.query(`SELECT c.*, t.thread_ts, t.channel, t.root_text, t.last_msg_at
                                FROM conversations c JOIN threads t ON t.id = c.thread_id`).all()) {
    const key = keyOfThread(row.thread_ts, row.bot_id);
    convs[key] = {
      session: key,
      rootText: row.root_text ?? null,
      lastMsgTs: iso(row.last_msg_at),
      messageId: row.root_message_id ?? null,
      activeJob: null,
      channel: row.channel ?? null,
      harnessSessionId: row.agent_session_id ?? null,
      ...(row.harness_session_file ? { harnessSessionFile: row.harness_session_file } : {}),
      ...(row.delivery_ctx ? { deliveryCtx: JSON.parse(row.delivery_ctx) } : {}),
      ...(row.notice_id ? { noticeId: row.notice_id } : {}),
      ...(row.reset_reason ? { resetReason: row.reset_reason } : {}),
      ...(row.reset_session ? { resetSession: row.reset_session } : {}),
    };
  }
  for (const round of db.query(`SELECT r.*, t.thread_ts, t.channel, t.root_text FROM loop_rounds r
                                  LEFT JOIN threads t ON t.id = r.thread_id`).all()) {
    const key = `${round.loop_id}-r${round.round}`;
    convs[key] = {
      session: `slack-${round.loop_id}-r${round.round}`,
      rootText: round.root_text ?? `${round.loop_id} round ${round.round}`,
      lastMsgTs: iso(round.started_at),
      messageId: round.thread_ts ?? null,
      activeJob: round.job_id ? `job-${round.job_id}` : null,
      channel: round.channel ?? null,
      harnessSessionId: round.agent_session_id ?? null,
      ...(round.harness_session_file ? { harnessSessionFile: round.harness_session_file } : {}),
    };
  }
  state.convs = convs;

  const jobs: Record<string, any> = {};
  for (const row of db.query("SELECT * FROM jobs").all()) {
    const key = row.conversation_id
      ? db.query(`SELECT 'slack-' || replace(t.thread_ts, '.', '') || '-' || c.bot_id AS k
                    FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE c.id = ?`).get(row.conversation_id)?.k
      : db.query(`SELECT loop_id || '-r' || round AS k FROM loop_rounds WHERE id = ? OR (job_id = ? AND ? IS NULL)`).get(row.target_loop_round_id, row.id, row.target_loop_round_id)?.k;
    const rowKey = row.key ?? key;
    jobs[`job-${row.id}`] = {
      id: `job-${row.id}`,
      key: rowKey,
      session: rowKey,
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
      waitFor: row.wait_for ?? undefined,
      retryAt: row.retry_at ? iso(row.retry_at) : undefined,
      waitLoggedAt: row.wait_logged_at ? iso(row.wait_logged_at) : undefined,
      deliveryError: row.delivery_error ?? undefined,
      deliveryRetryAt: row.delivery_retry_at ? iso(row.delivery_retry_at) : undefined,
      noop: Boolean(row.noop),
      ephemeral: Boolean(row.ephemeral),
      noticeId: row.notice_id ? `ntc-${row.notice_id}` : null,
      noticeSent: Boolean(row.notice_sent),
      attempts: row.attempts,
      deliveryAttempts: row.delivery_attempts,
      error: row.error_text ?? null,
      code: row.error_code ?? null,
      ...(row.raw ? { raw: row.raw } : {}),
      ...(row.cutoff_at ? { cutoffAt: iso(row.cutoff_at) } : {}),
      ...(row.cutoff_basis ? { cutoffBasis: row.cutoff_basis } : {}),
      ...(row.auto_terminated ? { autoTerminated: row.auto_terminated } : {}),
      ...(row.stall_cancelled ? { stallCancelled: true } : {}),
      ...(row.merged_into ? { mergedInto: row.merged_into } : {}),
      ...(row.turn_started_at ? { turnStartedAt: row.turn_started_at } : {}),
      ...(row.last_activity_at ? { lastActivityAt: iso(row.last_activity_at) } : {}),
      ...(row.budget_ms != null ? { budgetMs: row.budget_ms } : {}),
      ...(row.ask_declines ? { askDeclines: row.ask_declines } : {}),
      ...(row.ask_declined_at ? { askDeclinedAt: iso(row.ask_declined_at) } : {}),
      parts: db.query("SELECT * FROM job_parts WHERE job_id = ? ORDER BY seq").all(row.id).map((part: any) => ({ i: part.seq, messageId: part.message_id, hash: part.hash, sentAt: iso(part.sent_at) })),
      receipts: db.query("SELECT * FROM job_receipts WHERE job_id = ? ORDER BY seq").all(row.id).map((item: any) => ({ channel: item.channel, messageId: item.message_id, at: iso(item.at) })),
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
        ...(row.prompt_file ? { promptFile: row.prompt_file } : {}),
        ...(row.bound_key ? { boundKey: row.bound_key } : {}),
        ...(row.channel_post ? { channelPost: row.channel_post } : {}),
        attachments: db.query("SELECT * FROM job_attachments WHERE job_id = ? ORDER BY seq").all(row.id).map((item: any) => ({ kind: item.kind, path: item.path, name: item.name })),
      },
    };
  }
  // Runtime state: only rounds still running have rows
  for (const runtime of db.query("SELECT * FROM job_runtime").all()) {
    const job = jobs[`job-${runtime.job_id}`];
    if (!job) continue;
    if (runtime.pid != null || runtime.pid_start_ticks != null || runtime.pool_id != null || runtime.pool_session_id != null || runtime.started_at != null) {
      job.lease = { pid: runtime.pid, startTicks: runtime.pid_start_ticks, startedAt: runtime.started_at, poolId: runtime.pool_id, sessionId: runtime.pool_session_id, instanceId: runtime.instance_id };
    }
    const open = runtime.activity_open ? JSON.parse(runtime.activity_open) : null;
    if (open || runtime.started_at != null) job.activity = { at: runtime.started_at ?? Date.now(), open: open ? { ...open, at: open.at ?? runtime.started_at ?? Date.now() } : null };
    if (runtime.started_at != null) job.startedAt = runtime.started_at;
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
  state.jobs = jobs;

  // Dedupe and name uniqueness live only on the job row: backfilled during the rebuild, so a restart won't pick up the same message twice
  for (const [id, job] of Object.entries(jobs)) {
    if (job.inbound?.dedupeId) state.seen[job.inbound.dedupeId] = id;
    if (job.inbound?.name) state.seen[job.inbound.name] = id;
    if (["running", "retrying", "answered"].includes(job.status) && job.key && state.convs[job.key]) state.convs[job.key].activeJob = id;
  }

  const notices: Record<string, any> = {};
  for (const row of db.query("SELECT * FROM notices").all()) {
    notices[`ntc-${row.id}`] = {
      id: `ntc-${row.id}`,
      messageId: row.message_id,
      sentAt: iso(row.sent_at),
      botId: row.bot_id ?? undefined,
      code: row.code ?? undefined,
      text: row.text ?? undefined,
      prompt: row.prompt ?? undefined,
    };
  }
  state.notices = notices;

  const loops: Record<string, any> = {};
  for (const row of db.query("SELECT * FROM loops").all()) {
    loops[row.id] = {
      id: row.id, title: row.title ?? undefined, cron: row.cron, state: row.state, botId: row.bot_id ?? undefined,
      prompt: row.prompt ?? undefined, promptFile: row.prompt_file ?? undefined, promptInline: Boolean(row.prompt_inline),
      createdAt: iso(row.created_at), lastRunAt: iso(row.last_run_at), lastRunId: row.last_run_id,
      lastRound: row.last_round, lastOutcome: row.last_outcome, lastSkipAt: iso(row.last_skip_at), failStreak: row.fail_streak,
      lastMessageId: row.last_message_id ?? null,
    };
  }
  state.loops = loops;

  for (const row of db.query("SELECT * FROM thread_speakers").all()) {
    state.threadSpeak[row.thread_ts] = [...(state.threadSpeak[row.thread_ts] ?? []), row.bot_id];
  }
  for (const row of db.query("SELECT * FROM alert_mutes").all()) state.alerts[row.kind] = iso(row.at);
  const metaRows = new Map<any, any>(db.query("SELECT * FROM meta").all().map((row: any) => [row.k, row.v]));
  for (const [k, v] of metaRows) state.meta[k] = v;
  if (metaRows.has("boot_id") || metaRows.has("boot_at") || metaRows.has("boot_notice_id")) {
    state.meta.bootNotice = {
      bootId: metaRows.get("boot_id") ?? null,
      at: metaRows.get("boot_at") ?? null,
      noticeId: metaRows.get("boot_notice_id") ?? null,
    };
    delete state.meta.boot_id;
    delete state.meta.boot_at;
    delete state.meta.boot_notice_id;
  }
  if (metaRows.has("loop_throttle_at")) state.meta.loopThrottleAt = metaRows.get("loop_throttle_at");
  if (metaRows.has("cross_host_notices")) state.meta.crossHostNotices = JSON.parse(metaRows.get("cross_host_notices"));
  const maxNoticeId = Number(db.query("SELECT COALESCE(MAX(id), 0) AS id FROM notices").get()?.id ?? 0);
  state.meta.noticeSeq = Math.max(Number(metaRows.get("notice_seq") ?? 0), maxNoticeId);
  state.meta.jobSeq = Math.max(Number(metaRows.get("job_seq") ?? 0), Number(db.query("SELECT COALESCE(MAX(id), 0) AS id FROM jobs").get()?.id ?? 0));
  for (const row of db.query("SELECT * FROM loop_round_stamps ORDER BY at").all()) {
    state.meta.loopRoundStamps = [...(state.meta.loopRoundStamps ?? []), iso(row.at)];
  }
  for (const row of db.query("SELECT * FROM thread_relay_hops").all()) {
    state.meta.threadRelayHops = { ...(state.meta.threadRelayHops ?? {}), [row.thread_ts]: { count: row.count, ts: iso(row.ts) } };
  }
  const restart = db.query("SELECT * FROM restart WHERE id = 1").get();
  if (restart) {
    state.restart = {
      seq: restart.seq, status: restart.status, requestedAt: iso(restart.requested_at), reason: restart.reason ?? "",
      deadlineAt: iso(restart.deadline_at), waitedMs: restart.waited_ms, finishedJobs: restart.finished_jobs, error: restart.error ?? null,
    };
    state.meta.restartSeq = restart.seq;
  }
  return state;
}
