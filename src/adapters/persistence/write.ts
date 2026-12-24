/**
 * Write side: turns core's "there is a conversation here" actions into rows.
 *
 * Both functions are idempotent: repeated ensures on the same thread return the same id, and
 * repeated ensures on the same (thread, bot) still yield one row. Every message intake and every
 * round start in core goes through here, so repetition is the norm.
 */

export function ensureThread(db: any, { threadTs, channel = null, origin = "user", rootText = null, at = Date.now() }: { threadTs?: any; channel?: any; origin?: string; rootText?: any; at?: number } = {}): number {
  const ts = String(threadTs ?? "");
  if (!ts) throw new Error("ensureThread needs threadTs");
  const held = db.query("SELECT id, channel, root_text FROM threads WHERE thread_ts = ?").get(ts);
  if (held) {
    // The row that arrived first may lack channel or root text (e.g. the conversation landed before the message); fill in, never overwrite existing values
    if (channel && !held.channel) db.query("UPDATE threads SET channel = ? WHERE id = ?").run(channel, held.id);
    if (rootText && !held.root_text) db.query("UPDATE threads SET root_text = ? WHERE id = ?").run(rootText, held.id);
    return held.id;
  }
  return Number(
    db
      .query("INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)")
      .run(ts, channel ?? "", origin, rootText, at, at).lastInsertRowid,
  );
}

export function ensureConversation(db: any, { threadId, botId, at = Date.now() }: { threadId?: any; botId?: any; at?: number } = {}): number {
  const tid = Number(threadId);
  const bot = String(botId ?? "pi");
  const held = db.query("SELECT id FROM conversations WHERE thread_id = ? AND bot_id = ?").get(tid, bot);
  if (held) return held.id;
  return Number(
    db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(tid, bot, at).lastInsertRowid,
  );
}

import type { Notice } from "../../domain/notices/types.ts";

/**
 * The notice record, written before the flush that makes it survive: the platform
 * message is already out when the relay stores it, so a crash between the two must
 * leave a row, not a reused id.
 */
export function saveNotice(db: any, notice: Notice, sentAt: number): void {
  const rowNum = Number(String(notice.id).replace(/^ntc-/, ""));
  db.query("INSERT OR REPLACE INTO notices (id,message_id,sent_at,bot_id,code,text,prompt) VALUES (?,?,?,?,?,?,?)")
    .run(
      rowNum,
      String(notice.messageId ?? ""),
      Date.parse(String(notice.sentAt ?? "")) || sentAt,
      notice.botId ?? null,
      notice.code ?? null,
      notice.text ?? null,
      notice.prompt ?? null,
    );
}

/** The session handle reported by the harness; changes only this row, never other conversations. */
export function setAgentSession(db: any, conversationId: any, sessionId: any): boolean {
  const id = Number(conversationId);
  const value = sessionId == null ? null : String(sessionId);
  const result = db.query("UPDATE conversations SET agent_session_id = ? WHERE id = ?").run(value, id);
  return result.changes === 1;
}

/** The loop round's own harness handle; a schedule landing back on this round resumes through it. */
export function setRoundAgentSession(db: any, roundId: any, sessionId: any): boolean {
  const id = Number(roundId);
  const value = sessionId == null ? null : String(sessionId);
  const result = db.query("UPDATE loop_rounds SET agent_session_id = ? WHERE id = ?").run(value, id);
  return result.changes === 1;
}

/** The conversation's 30-day clock: only moves forward, never back. */
export function touchThread(db: any, threadId: any, at: number = Date.now()): void {
  db.query("UPDATE threads SET last_msg_at = max(IFNULL(last_msg_at,0), ?) WHERE id = ?").run(Number(at), Number(threadId));
}

/**
 * When a conversation round comes in, land this round's conversation as a row. Only accepts
 * `slack-<ts>-<bot>`: loop rounds and notices land via their own paths, so this skips them as-is.
 */
export function rememberConversation(db: any, job: any, { origin = "user" }: { origin?: string } = {}): { threadId: number; conversationId: number } | null {
  const key = String(job?.key ?? "");
  if (!key) return null;
  const match = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(key);
  const round = /^(.+)-r(\d+)$/.exec(key);
  if (round) return null;
  const threadTs = match ? `${match[1].slice(0, 10)}.${match[1].slice(10)}` : key;
  const botId = match ? match[2] : (/^slack-\d+-([a-z][a-z0-9-]*)$/.exec(key)?.[1] ?? String(job?.inbound?.botId ?? "pi"));
  const at = Date.parse(String(job?.createdAt ?? "")) || Date.now();
  const inbound = job?.inbound ?? {};
  const threadId = ensureThread(db, {
    threadTs,
    channel: inbound.channel ?? null,
    origin,
    rootText: inbound.rootText ?? null,
    at,
  });
  touchThread(db, threadId, at);
  const conversationId = ensureConversation(db, { threadId, botId, at });
  return { threadId, conversationId };
}

/** The set allowed by the jobs.status CHECK; statuses outside it are simply not written, to avoid blowing the constraint. */
const DB_STATUSES = new Set(["scheduled", "queued", "running", "retrying", "answered", "done", "failed", "cancelled", "interrupted"]);

const JOB_COLUMNS = [
  "id", "conversation_id", "kind", "status", "chain", "created_at", "updated_at", "due_at", "expires_at",
  "late_ms", "elapsed_ms", "channel", "thread", "reply_to", "message_id", "author_id", "author_username",
  "author_type", "author_bot_id", "mentioned", "dedupe_id", "name", "bot_id", "text", "root_text", "answer",
  "loop_output", "loop_round_status", "noop", "ephemeral", "auto", "notice_id", "notice_sent", "attempts",
  "delivery_attempts", "empty_retry_at", "delivery_failed_at", "retry_at", "delivery_error", "delivery_retry_at", "error_code", "error_text",
  "ask_declines", "ask_declined_at", "wait_for", "wait_logged_at",
  "key", "raw", "cutoff_at", "cutoff_basis", "auto_terminated", "stall_cancelled", "merged_into",
  "turn_started_at", "channel_post", "last_activity_at", "budget_ms", "prompt_file", "bound_key", "session", "run_started_at",
];

const ms = (value: any): number | null => {
  const at = Date.parse(String(value ?? ""));
  return Number.isFinite(at) ? at : null;
};
const opt = (value: any): string | null => (value == null ? null : String(value));
const noticeSeq = (value: any): number | null => {
  if (value == null || value === "") return null;
  const n = Number(String(value).replace(/^ntc-/, ""));
  return Number.isFinite(n) ? n : null;
};
/** The Slack bot lives in the key suffix; split it out of the key when inbound carries no botId. */
const botFromKey = (key: unknown): string | null => /^slack-\d+-([a-z][a-z0-9-]*)$/.exec(String(key ?? ""))?.[1] ?? null;

/** In-memory job object → one row. Idempotent: repeated saves under the same id only update mutable columns. */
export function saveJob(db: any, job: any, { conversationId = null, targetRoundId = null }: { conversationId?: any; targetRoundId?: any } = {}): number {
  const id = Number(String(job.id ?? "").replace(/^job-/, ""));
  if (!Number.isFinite(id)) throw new Error(`saveJob: bad id ${job?.id}`);
  // This round hasn't ended yet (retrying / answered): the row keeps its last legal status until a terminal state arrives
  if (!DB_STATUSES.has(String(job.status ?? ""))) return id;
  const inbound = job.inbound ?? {};
  const row: Record<string, any> = {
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
    mentioned: Array.isArray(inbound.mentioned) && inbound.mentioned.length ? JSON.stringify(inbound.mentioned) : null,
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
    turn_started_at: typeof job.turnStartedAt === "number" ? job.turnStartedAt : ms(job.turnStartedAt),
    channel_post: opt(inbound.channelPost ?? job.channelPost),
    last_activity_at: ms(job.lastActivityAt),
    budget_ms: Number.isFinite(Number(job.budgetMs)) ? Number(job.budgetMs) : null,
    prompt_file: opt(inbound.promptFile ?? job.promptFile),
    bound_key: opt(inbound.boundKey ?? job.boundKey),
    session: opt(job.session ?? job.key),
    run_started_at: Number.isFinite(Number(job.startedAt)) ? Number(job.startedAt) : null,
    target_loop_round_id: targetRoundId,
  };
  // Foreign keys not passed this time keep the db's values. Must read before the INSERT: the CHECK
  // evaluates during the UPSERT's insert phase, so relying on COALESCE in DO UPDATE is too late.
  const held = db.query("SELECT conversation_id, target_loop_round_id FROM jobs WHERE id = ?").get(id);
  row.conversation_id = conversationId ?? held?.conversation_id ?? null;
  row.target_loop_round_id = targetRoundId ?? held?.target_loop_round_id ?? null;
  const columns = JOB_COLUMNS.concat(["target_loop_round_id"]);
  const updates = columns
    .filter((name) => name !== "id")
    .map((name) => `${name} = excluded.${name}`);
  db.query(
    `INSERT INTO jobs (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})
     ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")}`,
  ).run(...columns.map((name) => row[name]));
  if (Array.isArray(job.parts)) {
    db.query("DELETE FROM job_parts WHERE job_id = ?").run(id);
    const insert = db.prepare("INSERT INTO job_parts (job_id,seq,message_id,hash,sent_at,located,uncertain_since,kind) VALUES (?,?,?,?,?,?,?,?)");
    for (const item of job.parts) {
      insert.run(id, Number(item.i ?? 0), String(item.messageId ?? ""), item.hash ?? null, ms(item.sentAt), item.located ? 1 : 0, Number.isFinite(Number(item.uncertainSince)) ? Number(item.uncertainSince) : null, opt(item.kind));
    }
  }
  if (Array.isArray(job.receipts)) {
    db.query("DELETE FROM job_receipts WHERE job_id = ?").run(id);
    const insertReceipt = db.prepare("INSERT INTO job_receipts (job_id,seq,channel,message_id,at,name,bot_id) VALUES (?,?,?,?,?,?,?)");
    job.receipts.forEach((item: any, seq: any) => {
      insertReceipt.run(id, seq, opt(item.channel), opt(item.messageId), ms(item.at), opt(item.name), opt(item.botId));
    });
  }
  saveJobRuntime(db, job);
  // Inbound attachments: rewritten wholesale, same shape as job_parts. mime is not stored (the table
  // has no such column) — kind=image plus the extension is enough to rebuild on read (expandAttachments infers it).
  db.query("DELETE FROM job_attachments WHERE job_id = ?").run(id);
  const insertAttachment = db.prepare("INSERT INTO job_attachments (job_id,seq,kind,path,name,mime) VALUES (?,?,?,?,?,?)");
  (Array.isArray(inbound.attachments) ? inbound.attachments : []).forEach((file: any, seq: any) => {
    if (!file?.path) return;
    insertAttachment.run(id, seq, opt(file.kind), String(file.path), opt(file.name), opt(file.mime));
  });
  // Words inserted during a round: rewritten wholesale. A steer only has single-digit rows, so
  // DELETE + INSERT is simpler than diffing by seq and leaves no leftover rows from the previous
  // round. The `job-` prefix has already been stripped here.
  db.query("DELETE FROM job_steers WHERE job_id = ?").run(id);
  const insertSteer = db.prepare(
    "INSERT INTO job_steers (job_id,seq,ts,message_id,at,text,chars,disposition,consumed,kind) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  (job.steers ?? []).forEach((item: any, seq: any) => {
    const text = String(item.text ?? "");
    insertSteer.run(
      id, seq, opt(item.ts), opt(item.messageId), ms(item.at), text,
      Number(item.chars ?? text.length), opt(item.disposition), item.consumed ? 1 : 0, opt(item.kind),
    );
  });
  return id;
}

/**
 * A round has consumed these interrupts: only `consumed` is flipped, body and order stay.
 * Located by (job, seq), no wholesale rewrite — other rows shouldn't move because of one consumption.
 */
export function consumeSteers(db: any, jobId: any, seqs: any): number {
  if (!Array.isArray(seqs) || !seqs.length) return 0;
  const id = Number(String(jobId ?? "").replace(/^job-/, ""));
  if (!Number.isFinite(id)) return 0;
  const update = db.prepare("UPDATE job_steers SET consumed = 1 WHERE job_id = ? AND seq = ?");
  let changed = 0;
  for (const seq of seqs) changed += update.run(id, Number(seq)).changes;
  return changed;
}

/**
 * A loop round's row. `(loop_id, round)` is the unique key; reopening the same round only updates
 * job_id — the job may be gone after the round was cleaned up, and the next round won't write the same (loop_id, round).
 */
export function rememberRound(db: any, { loopId, round, jobId = null, sessionId = null, startedAt = Date.now() }: { loopId?: any; round?: any; jobId?: any; sessionId?: any; startedAt?: number } = {}): number {
  const id = jobId == null ? null : Number(String(jobId).replace(/^job-/, ""));
  const held = db.query("SELECT id FROM loop_rounds WHERE loop_id = ? AND round = ?").get(String(loopId), Number(round));
  if (held) {
    if (id != null) db.query("UPDATE loop_rounds SET job_id = ? WHERE id = ?").run(id, held.id);
    return held.id;
  }
  return Number(
    db
      .query("INSERT INTO loop_rounds (job_id,loop_id,round,agent_session_id,started_at) VALUES (?,?,?,?,?)")
      .run(id, String(loopId), Number(round), sessionId == null ? null : String(sessionId), Number(startedAt)).lastInsertRowid,
  );
}

/** The loop definition must have a row before rounds can reference it. Only fills the minimum required columns; existing values are not overwritten. */
export function ensureLoop(db: any, loop: any, at: number = Date.now()): string {
  const id = String(loop?.id ?? "");
  if (!id) throw new Error("ensureLoop needs an id");
  const held = db.query("SELECT id FROM loops WHERE id = ?").get(id);
  if (held) return id;
  db.query("INSERT INTO loops (id,title,cron,state,bot_id,prompt,prompt_file,prompt_inline,created_at,last_round,fail_streak) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, loop.title ?? null, String(loop.cron ?? ""), String(loop.state ?? "armed"), loop.botId ?? null,
      loop.prompt ?? null, loop.promptFile ?? null, loop.promptInline ? 1 : 0, at, Number(loop.lastRound ?? 0), Number(loop.failStreak ?? 0));
  return id;
}

/** Runtime fields of one running round: the row follows the job it belongs to. */
export function saveJobRuntime(db: any, job: any): void {
  const id = Number(String(job?.id ?? "").replace(/^job-/, ""));
  if (!Number.isFinite(id)) return;
  const lease = job.lease;
  const activity = job.activity;
  const progress = job.progress;
  const runtime = {
    instance_id: String(lease?.instanceId ?? job.instanceId ?? "unknown"),
    pid: lease?.pid ?? null,
    pid_start_ticks: lease?.startTicks ?? null,
    pool_id: lease?.poolId ?? null,
    pool_session_id: lease?.sessionId ?? null,
    started_at: lease?.startedAt ?? null,
    activity_at: activity ? (Number.isFinite(Number(activity.at)) ? Number(activity.at) : ms(activity.at)) : null,
    activity_open: activity?.open ? JSON.stringify(activity.open) : null,
    turn_waiting_at: Number.isFinite(Number(job.turnWaitingAt)) ? Number(job.turnWaitingAt) : null,
    waiting_first_frame: job.waitingFirstFrame ? 1 : 0,
    progress_mode: progress?.mode ?? null,
    progress_message_id: progress?.messageId ?? null,
    progress_name: progress?.name ?? null,
    stall_at: ms(job.stallNotifiedAt),
    stall_silence_ms: Number.isFinite(Number(job.stallSilenceMs)) ? Number(job.stallSilenceMs) : null,
    stall_reason: opt(job.stallReason),
    stall_tool: opt(job.stallTool),
    stall_running_ms: Number.isFinite(Number(job.stallRunningMs)) ? Number(job.stallRunningMs) : null,
    budget_noticed_at: ms(job.budgetNoticedAt),
    budget_graced_at: ms(job.budgetGracedAt),
    budget_ends_at: ms(job.budgetEndsAt),
    budget_ended_at: ms(job.budgetEndedAt),
    loop_notice_at: ms(job.loopNoticeAt),
    loop_notice_count: Number(job.loopNoticeCount ?? 0),
    ask_restart: job.askRestart ? 1 : 0,
    loop_parked_at: ms(job.loopParkedAt),
    parked_round_minutes: Number.isFinite(Number(job.parkedRoundMinutes)) ? Number(job.parkedRoundMinutes) : null,
    cutoff_at: ms(job.cutoffAt),
    cutoff_basis: opt(job.cutoffBasis),
    budget_ms: Number.isFinite(Number(job.budgetMs)) ? Number(job.budgetMs) : null,
    last_activity_at: ms(job.lastActivityAt),
  };
  const columns = Object.keys(runtime);
  const updates = columns.filter((name) => name !== "job_id").map((name) => `${name} = excluded.${name}`);
  db.query(
    `INSERT INTO job_runtime (job_id,${columns.join(",")}) VALUES (?,${columns.map(() => "?").join(",")})
     ON CONFLICT(job_id) DO UPDATE SET ${updates.join(", ")}`,
  ).run(id, ...columns.map((name) => (runtime as any)[name]));
}

/** The round counter on the loop row: ensureLoop writes it only on first insert; every round advances it after that. */
export function touchLoop(db: any, { loopId, round, runId = null, at = Date.now() }: { loopId?: any; round?: any; runId?: any; at?: number } = {}): void {
  db.query("UPDATE loops SET last_round = ?, last_run_id = ?, last_run_at = ? WHERE id = ?")
    .run(Number(round), runId == null ? null : String(runId), Number(at), String(loopId));
}

/** Whole-row upsert of the loop definition: create, change cron/title/bot, pause and resume all go through here. */
export function saveLoop(db: any, loop: any, at: number = Date.now()): string {
  const id = String(loop?.id ?? "");
  if (!id) throw new Error("saveLoop needs an id");
  db.query(`INSERT INTO loops (id,title,cron,state,bot_id,prompt,prompt_file,prompt_inline,created_at,last_run_at,last_run_id,last_round,last_outcome,last_skip_at,fail_streak,last_message_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET title=excluded.title, cron=excluded.cron, state=excluded.state, bot_id=excluded.bot_id,
              prompt=excluded.prompt, prompt_file=excluded.prompt_file, prompt_inline=excluded.prompt_inline,
              last_run_at=excluded.last_run_at, last_run_id=excluded.last_run_id, last_round=excluded.last_round,
              last_outcome=excluded.last_outcome, last_skip_at=excluded.last_skip_at, fail_streak=excluded.fail_streak,
              last_message_id=excluded.last_message_id, created_at=excluded.created_at`)
    .run(id, loop.title ?? null, String(loop.cron ?? ""), String(loop.state ?? "armed"), loop.botId ?? null,
      loop.prompt ?? null, loop.promptFile ?? null, loop.promptInline ? 1 : 0,
      Date.parse(String(loop.createdAt ?? "")) || at,
      Date.parse(String(loop.lastRunAt ?? "")) || null, loop.lastRunId ?? null, Number(loop.lastRound ?? 0),
      loop.lastOutcome ?? null, Date.parse(String(loop.lastSkipAt ?? "")) || null, Number(loop.failStreak ?? 0),
      loop.lastMessageId ?? null);
  return id;
}



/** Deleting a loop means deleting everything about it in the db: the rounds' jobs, schedules pointing at rounds, round rows, the definition row. The id is released with it. */
export function purgeLoop(db: any, loopId: unknown, jobIds: any[] = []): void {
  const id = String(loopId ?? "");
  db.transaction(() => {
    const rows = db
      .query(`SELECT job_id AS id FROM loop_rounds WHERE loop_id = ? AND job_id IS NOT NULL
              UNION SELECT id FROM jobs WHERE target_loop_round_id IN (SELECT id FROM loop_rounds WHERE loop_id = ?)`)
      .all(id, id);
    const ids = new Set(rows.map((row: any) => Number(row.id)));
    const runId = new RegExp(`^${id}-r\\d+$`);
    for (const row of db.query("SELECT id, dedupe_id FROM jobs WHERE kind = 'loop' AND substr(dedupe_id, 1, ?) = ?").all(id.length + 2, `${id}-r`)) {
      if (runId.test(String(row.dedupe_id))) ids.add(Number(row.id));
    }
    for (const jobId of jobIds) {
      const n = Number(String(jobId).replace(/^job-/, ""));
      if (Number.isFinite(n)) ids.add(n);
    }
    const drop = db.prepare("DELETE FROM jobs WHERE id = ?");
    for (const jobId of ids) drop.run(jobId);
    db.query("DELETE FROM loop_rounds WHERE loop_id = ?").run(id);
    db.query("DELETE FROM loops WHERE id = ?").run(id);
  })();
}

/** Conversation columns that only existed in the projection: each write lands on the row directly. */
export function saveConversationFields(db: any, conversationId: any, fields: Record<string, any>): boolean {
  const id = Number(conversationId);
  if (!Number.isFinite(id)) return false;
  const allowed = ["agent_session_id", "harness_session_file", "delivery_ctx", "notice_id", "reset_reason", "reset_session", "root_message_id", "session"];
  const names = Object.keys(fields).filter((name) => allowed.includes(name));
  if (!names.length) return false;
  const values = names.map((name) => {
    const value = fields[name];
    if (value === undefined) return null;
    return value === null ? null : typeof value === "object" ? JSON.stringify(value) : String(value);
  });
  const result = db.query(`UPDATE conversations SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE id = ?`).run(...values, id);
  return result.changes === 1;
}

export function setConversationHarnessFile(db: any, conversationId: any, file: any): boolean {
  return saveConversationFields(db, conversationId, { harness_session_file: file ?? null });
}

export function setRoundHarnessFile(db: any, roundId: any, file: any): boolean {
  const result = db.query("UPDATE loop_rounds SET harness_session_file = ? WHERE id = ?").run(file == null ? null : String(file), Number(roundId));
  return result.changes === 1;
}

export function setThreadSpeakers(db: any, threadTs: any, botIds: any[]): void {
  const ts = String(threadTs ?? "");
  if (!ts) return;
  db.transaction(() => {
    db.query("DELETE FROM thread_speakers WHERE thread_ts = ?").run(ts);
    const insert = db.prepare("INSERT OR REPLACE INTO thread_speakers (thread_ts,bot_id) VALUES (?,?)");
    for (const bot of [...new Set((botIds ?? []).map(String))]) insert.run(ts, bot);
  })();
}

export function setAlertMute(db: any, kind: any, atIso: any): void {
  const at = Date.parse(String(atIso ?? ""));
  if (!Number.isFinite(at)) return;
  db.query("INSERT OR REPLACE INTO alert_mutes (kind,at) VALUES (?,?)").run(String(kind), at);
}

export function setMeta(db: any, key: any, value: any): void {
  if (value === null || value === undefined) {
    db.query("DELETE FROM meta WHERE k = ?").run(String(key));
    return;
  }
  db.query("INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)").run(String(key), String(value));
}

export function saveRestartRow(db: any, restart: any): void {
  db.query("DELETE FROM restart").run();
  if (!restart) return;
  db.query("INSERT INTO restart (id,seq,status,requested_at,reason,deadline_at,waited_ms,finished_jobs,error) VALUES (1,?,?,?,?,?,?,?,?)")
    .run(
      Number(restart.seq ?? 0),
      String(restart.status ?? "pending"),
      Date.parse(String(restart.requestedAt ?? "")) || null,
      restart.reason ?? "",
      Date.parse(String(restart.deadlineAt ?? "")) || null,
      Number(restart.waitedMs ?? 0),
      Number(restart.finishedJobs ?? 0),
      restart.error ?? null,
    );
}

export function appendLoopRoundStamp(db: any, atMs: number): void {
  db.query("INSERT OR IGNORE INTO loop_round_stamps (at) VALUES (?)").run(Number(atMs));
  db.query("DELETE FROM loop_round_stamps WHERE at NOT IN (SELECT at FROM loop_round_stamps ORDER BY at DESC LIMIT 400)").run();
}

export function saveThreadRelayHop(db: any, threadTs: any, hop: any): void {
  const ts = String(threadTs ?? "");
  if (!ts || !hop) return;
  const text = hop.ts == null ? null : String(hop.ts);
  const numeric = Number.isInteger(Number(text)) ? Number(text) : 0;
  db.query("INSERT OR REPLACE INTO thread_relay_hops (thread_ts,count,ts,ts_text,noticed) VALUES (?,?,?,?,?)")
    .run(ts, Number(hop.count ?? 0), numeric, text, hop.noticed ? 1 : 0);
}

export function deleteThreadRelayHop(db: any, threadTs: any): void {
  db.query("DELETE FROM thread_relay_hops WHERE thread_ts = ?").run(String(threadTs ?? ""));
}

/** After a loop round sends its result out, that message is the thread this round opened; schedule landing spots rely on it. */
export function attachRoundThread(db: any, { loopId, round, messageTs, channel = null, at = Date.now() }: { loopId?: any; round?: any; messageTs?: any; channel?: any; at?: number } = {}): number | null {
  if (!messageTs) return null;
  const threadId = ensureThread(db, { threadTs: String(messageTs), channel, origin: "loop_result", at });
  db.query("UPDATE loop_rounds SET thread_id = ? WHERE loop_id = ? AND round = ?").run(threadId, String(loopId), Number(round));
  return threadId;
}
