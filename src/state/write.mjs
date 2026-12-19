/**
 * 写侧：把 core 里「这里有一条会话」的动作落成行。
 *
 * 两个函数都幂等：同一个 thread 反复 ensure 返回同一个 id，同一个 (thread, bot)
 * 反复 ensure 也只有一行。core 里每一次接消息、每一次起轮次都会走这里，所以重复是常态。
 */

export function ensureThread(db, { threadTs, channel = null, origin = "user", rootText = null, at = Date.now() } = {}) {
  const ts = String(threadTs ?? "");
  if (!ts) throw new Error("ensureThread needs threadTs");
  const held = db.query("SELECT id, channel, root_text FROM threads WHERE thread_ts = ?").get(ts);
  if (held) {
    // 先到的行可能缺频道或根正文（例如会话先于消息落库）；补上，不覆盖已有值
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

export function ensureConversation(db, { threadId, botId, at = Date.now() } = {}) {
  const tid = Number(threadId);
  const bot = String(botId ?? "pi");
  const held = db.query("SELECT id FROM conversations WHERE thread_id = ? AND bot_id = ?").get(tid, bot);
  if (held) return held.id;
  return Number(
    db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(tid, bot, at).lastInsertRowid,
  );
}

/** harness 报回的会话句柄；只改这一行，不碰别的会话。 */
export function setAgentSession(db, conversationId, sessionId) {
  const id = Number(conversationId);
  const value = sessionId == null ? null : String(sessionId);
  const result = db.query("UPDATE conversations SET agent_session_id = ? WHERE id = ?").run(value, id);
  return result.changes === 1;
}

/** loop 轮自己的 harness 句柄；排程落回这轮时靠它续。 */
export function setRoundAgentSession(db, roundId, sessionId) {
  const id = Number(roundId);
  const value = sessionId == null ? null : String(sessionId);
  const result = db.query("UPDATE loop_rounds SET agent_session_id = ? WHERE id = ?").run(value, id);
  return result.changes === 1;
}

/** 会话的 30 天时钟：只前进，不后退。 */
export function touchThread(db, threadId, at = Date.now()) {
  db.query("UPDATE threads SET last_msg_at = max(IFNULL(last_msg_at,0), ?) WHERE id = ?").run(Number(at), Number(threadId));
}

/**
 * 一轮对话进来时，把这轮的会话落成行。只认 `slack-<ts>-<bot>`：
 * loop 轮与通知在各自的路径上落库，这里遇到就原样跳过。
 */
export function rememberConversation(db, job, { origin = "user" } = {}) {
  const match = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(String(job?.key ?? ""));
  if (!match) return null;
  const threadTs = `${match[1].slice(0, 10)}.${match[1].slice(10)}`;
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
  const conversationId = ensureConversation(db, { threadId, botId: match[2], at });
  return { threadId, conversationId };
}

/** jobs.status 的 CHECK 允许的集合；不在里面的状态直接不写，免得炸约束。 */
const DB_STATUSES = new Set(["scheduled", "queued", "running", "retrying", "answered", "done", "failed", "cancelled", "interrupted"]);

const JOB_COLUMNS = [
  "id", "conversation_id", "kind", "status", "chain", "created_at", "updated_at", "due_at", "expires_at",
  "late_ms", "elapsed_ms", "channel", "thread", "reply_to", "message_id", "author_id", "author_username",
  "author_type", "author_bot_id", "mentioned", "dedupe_id", "name", "bot_id", "text", "root_text", "answer",
  "loop_output", "loop_round_status", "noop", "ephemeral", "auto", "notice_id", "notice_sent", "attempts",
  "delivery_attempts", "empty_retry_at", "delivery_failed_at", "retry_at", "delivery_error", "delivery_retry_at", "error_code", "error_text",
  "ask_declines", "ask_declined_at", "wait_for", "wait_logged_at",
];

const ms = (value) => {
  const at = Date.parse(String(value ?? ""));
  return Number.isFinite(at) ? at : null;
};
const opt = (value) => (value == null ? null : String(value));
const noticeSeq = (value) => {
  if (value == null || value === "") return null;
  const n = Number(String(value).replace(/^ntc-/, ""));
  return Number.isFinite(n) ? n : null;
};
/** Slack 的 bot 在 key 后缀里；inbound 不带 botId 时从 key 拆。 */
const botFromKey = (key) => /^slack-\d+-([a-z][a-z0-9-]*)$/.exec(String(key ?? ""))?.[1] ?? null;

/** 内存里的 job 对象 → 一行。幂等：同一 id 反复存只更新可变列。 */
export function saveJob(db, job, { conversationId = null, targetRoundId = null } = {}) {
  const id = Number(String(job.id ?? "").replace(/^job-/, ""));
  if (!Number.isFinite(id)) throw new Error(`saveJob: bad id ${job?.id}`);
  // 这一轮还没结束（retrying / answered）：行留在上一次的合法状态，等终态再写
  if (!DB_STATUSES.has(String(job.status ?? ""))) return id;
  const inbound = job.inbound ?? {};
  const row = {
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
    target_loop_round_id: targetRoundId,
  };
  // 外键这次没传就沿用库里的值。必须在 INSERT 之前读：CHECK 在 UPSERT 的插入阶段就会求值，
  // 只靠 DO UPDATE 里的 COALESCE 已经太晚。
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
    const insert = db.prepare("INSERT INTO job_parts (job_id,seq,message_id,hash,sent_at) VALUES (?,?,?,?,?)");
    for (const item of job.parts) insert.run(id, Number(item.i ?? 0), String(item.messageId ?? ""), item.hash ?? null, ms(item.sentAt));
  }
  // 入站附件：整段重写，与 job_parts 同形。mime 不落库（表里没有这一列）——
  // 读回时 kind=image 加扩展名就够重建（expandAttachments 会推）。
  db.query("DELETE FROM job_attachments WHERE job_id = ?").run(id);
  const insertAttachment = db.prepare("INSERT INTO job_attachments (job_id,seq,kind,path,name) VALUES (?,?,?,?,?)");
  (Array.isArray(inbound.attachments) ? inbound.attachments : []).forEach((file, seq) => {
    if (!file?.path) return;
    insertAttachment.run(id, seq, opt(file.kind), String(file.path), opt(file.name));
  });
  // 一轮里插进来的话：整段重写。一次 steer 只有个位数行，DELETE + INSERT 比按 seq
  // 比对简单，也不会留下上一轮写完就再没人碰的残行。`job-` 前缀在这里已经被拆掉。
  db.query("DELETE FROM job_steers WHERE job_id = ?").run(id);
  const insertSteer = db.prepare(
    "INSERT INTO job_steers (job_id,seq,ts,message_id,at,text,chars,disposition,consumed,kind) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  (job.steers ?? []).forEach((item, seq) => {
    const text = String(item.text ?? "");
    insertSteer.run(
      id, seq, opt(item.ts), opt(item.messageId), ms(item.at), text,
      Number(item.chars ?? text.length), opt(item.disposition), item.consumed ? 1 : 0, opt(item.kind),
    );
  });
  return id;
}

/**
 * 一轮把这些插话收下了：只翻 `consumed`，正文与顺序都留着。
 * 按 (job, seq) 定位，不重写整段——别的行不该因为一次消费而变动。
 */
export function consumeSteers(db, jobId, seqs) {
  if (!Array.isArray(seqs) || !seqs.length) return 0;
  const id = Number(String(jobId ?? "").replace(/^job-/, ""));
  if (!Number.isFinite(id)) return 0;
  const update = db.prepare("UPDATE job_steers SET consumed = 1 WHERE job_id = ? AND seq = ?");
  let changed = 0;
  for (const seq of seqs) changed += update.run(id, Number(seq)).changes;
  return changed;
}

/**
 * 一轮 loop 的行。`(loop_id, round)` 是唯一键，重复开同一轮只更新 job_id——
 * job 可能在轮次被清理后不在了，下一轮不会再写同一个 (loop_id, round)。
 */
export function rememberRound(db, { loopId, round, jobId = null, sessionId = null, startedAt = Date.now() } = {}) {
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

/** loop 定义必须先有行，round 才能引用它。只补最小必填列，已有的不覆盖。 */
export function ensureLoop(db, loop, at = Date.now()) {
  const id = String(loop?.id ?? "");
  if (!id) throw new Error("ensureLoop needs an id");
  const held = db.query("SELECT id FROM loops WHERE id = ?").get(id);
  if (held) return id;
  db.query("INSERT INTO loops (id,title,cron,state,bot_id,prompt,prompt_file,prompt_inline,created_at,last_round,fail_streak) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, loop.title ?? null, String(loop.cron ?? ""), String(loop.state ?? "armed"), loop.botId ?? null,
      loop.prompt ?? null, loop.promptFile ?? null, loop.promptInline ? 1 : 0, at, Number(loop.lastRound ?? 0), Number(loop.failStreak ?? 0));
  return id;
}

/** loop 行上的轮次计数：ensureLoop 只在首次插入时写，之后每轮都要推进。 */
export function touchLoop(db, { loopId, round, runId = null, at = Date.now() } = {}) {
  db.query("UPDATE loops SET last_round = ?, last_run_id = ?, last_run_at = ? WHERE id = ?")
    .run(Number(round), runId == null ? null : String(runId), Number(at), String(loopId));
}

/** loop 定义整行 upsert：创建、改 cron/title/bot、暂停与恢复都走这里。 */
export function saveLoop(db, loop, at = Date.now()) {
  const id = String(loop?.id ?? "");
  if (!id) throw new Error("saveLoop needs an id");
  db.query(`INSERT INTO loops (id,title,cron,state,bot_id,prompt,prompt_file,prompt_inline,created_at,last_run_at,last_run_id,last_round,last_outcome,last_skip_at,fail_streak)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET title=excluded.title, cron=excluded.cron, state=excluded.state, bot_id=excluded.bot_id,
              prompt=excluded.prompt, prompt_file=excluded.prompt_file, prompt_inline=excluded.prompt_inline,
              last_run_at=excluded.last_run_at, last_run_id=excluded.last_run_id, last_round=excluded.last_round,
              last_outcome=excluded.last_outcome, last_skip_at=excluded.last_skip_at, fail_streak=excluded.fail_streak`)
    .run(id, loop.title ?? null, String(loop.cron ?? ""), String(loop.state ?? "armed"), loop.botId ?? null,
      loop.prompt ?? null, loop.promptFile ?? null, loop.promptInline ? 1 : 0,
      Date.parse(String(loop.createdAt ?? "")) || at,
      Date.parse(String(loop.lastRunAt ?? "")) || null, loop.lastRunId ?? null, Number(loop.lastRound ?? 0),
      loop.lastOutcome ?? null, Date.parse(String(loop.lastSkipAt ?? "")) || null, Number(loop.failStreak ?? 0));
  return id;
}



/** 删 loop 就是把它在库里的一切都删掉：轮次的 job、指向轮次的排程、轮次行、定义行。id 随之释放。 */
export function purgeLoop(db, loopId, jobIds = []) {
  const id = String(loopId ?? "");
  db.transaction(() => {
    const rows = db
      .query(`SELECT job_id AS id FROM loop_rounds WHERE loop_id = ? AND job_id IS NOT NULL
              UNION SELECT id FROM jobs WHERE target_loop_round_id IN (SELECT id FROM loop_rounds WHERE loop_id = ?)`)
      .all(id, id);
    const ids = new Set(rows.map((row) => Number(row.id)));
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

/** 一轮 loop 把结果发出去之后，那条消息就是这一轮开的 thread；排程落点靠它。 */
export function attachRoundThread(db, { loopId, round, messageTs, channel = null, at = Date.now() } = {}) {
  if (!messageTs) return null;
  const threadId = ensureThread(db, { threadTs: String(messageTs), channel, origin: "loop_result", at });
  db.query("UPDATE loop_rounds SET thread_id = ? WHERE loop_id = ? AND round = ?").run(threadId, String(loopId), Number(round));
  return threadId;
}
