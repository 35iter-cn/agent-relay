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
