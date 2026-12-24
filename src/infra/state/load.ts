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
      messageId: null,
      activeJob: null,
      channel: row.channel ?? null,
      harnessSessionId: row.agent_session_id ?? null,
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
    };
  }
  state.convs = convs;

  const jobs: Record<string, any> = {};
  for (const row of db.query("SELECT * FROM jobs").all()) {
    const key = row.conversation_id
      ? db.query(`SELECT 'slack-' || replace(t.thread_ts, '.', '') || '-' || c.bot_id AS k
                    FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE c.id = ?`).get(row.conversation_id)?.k
      : db.query(`SELECT loop_id || '-r' || round AS k FROM loop_rounds WHERE id = ? OR (job_id = ? AND ? IS NULL)`).get(row.target_loop_round_id, row.id, row.target_loop_round_id)?.k;
    jobs[`job-${row.id}`] = {
      id: `job-${row.id}`,
      key,
      session: key,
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
        attachments: db.query("SELECT * FROM job_attachments WHERE job_id = ? ORDER BY seq").all(row.id).map((item: any) => ({ kind: item.kind, path: item.path, name: item.name })),
      },
    };
  }
  // Runtime state: only rounds still running have rows
  for (const runtime of db.query("SELECT * FROM job_runtime").all()) {
    const job = jobs[`job-${runtime.job_id}`];
    if (!job) continue;
    job.lease = { pid: runtime.pid, startTicks: runtime.pid_start_ticks, startedAt: runtime.started_at, poolId: runtime.pool_id, sessionId: runtime.pool_session_id, instanceId: runtime.instance_id };
    job.activity = { at: runtime.started_at ?? Date.now(), open: runtime.activity_open ? JSON.parse(runtime.activity_open) : null };
    job.waitingFirstFrame = Boolean(runtime.waiting_first_frame);
    job.turnWaitingAt = runtime.turn_waiting_at;
    job.stallNotifiedAt = iso(runtime.stall_at);
    job.stallReason = runtime.stall_reason;
    job.progress = runtime.progress_message_id ? { mode: runtime.progress_mode, messageId: runtime.progress_message_id, name: runtime.progress_name } : null;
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
  const maxNoticeId = Number(db.query("SELECT COALESCE(MAX(id), 0) AS id FROM notices").get()?.id ?? 0);
  state.meta.noticeSeq = Math.max(Number(metaRows.get("notice_seq") ?? 0), maxNoticeId);
  state.meta.jobSeq = Math.max(Number(metaRows.get("job_seq") ?? 0), 0);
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
