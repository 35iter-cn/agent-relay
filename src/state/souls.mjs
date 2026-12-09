/**
 * souls 表的读写。身份库是全局的；会话只在自己那一行上记住正在用哪一个
 * （`conversations.soul_id`）以及下一轮要不要先换会话（`conversations.reset_pending`）。
 *
 * 冷启动的标记不属于 soul：换身份、改了身份正文、`conversation reload` 置的都是同一列，
 * 所以这里的读写函数不叫 soulReset。
 *
 * 这里没有「整份状态」：每个函数回答一行，调用方拿到的是表的形状。
 */

export function listSouls(db) {
  return db
    .query("SELECT id, name, content, created_by, created_at, updated_at FROM souls ORDER BY name")
    .all();
}

export function soulByName(db, name) {
  return db.query("SELECT * FROM souls WHERE name = ?").get(String(name ?? "")) ?? null;
}

export function soulById(db, id) {
  return db.query("SELECT * FROM souls WHERE id = ?").get(Number(id)) ?? null;
}

/**
 * 同名就是更新：id 与 created_by 不动，只换 content 和 updated_at。
 * @returns {{ id: number, created: boolean }}
 */
export function upsertSoul(db, { name, content, createdBy = null, at = Date.now() } = {}) {
  const existing = soulByName(db, name);
  if (existing) {
    // 同样的正文不算一次修改：不必为它重开会话。
    if (existing.content === String(content)) return { id: existing.id, created: false, changed: false };
    db.query("UPDATE souls SET content = ?, updated_at = ? WHERE id = ?").run(String(content), Number(at), existing.id);
    return { id: existing.id, created: false, changed: true };
  }
  const row = db
    .query("INSERT INTO souls (name, content, created_by, created_at, updated_at) VALUES (?,?,?,?,?)")
    .run(String(name), String(content), createdBy, Number(at), Number(at));
  return { id: Number(row.lastInsertRowid), created: true, changed: true };
}

/** @returns {boolean} 删掉了才 true；不存在的名字由调用方先查。 */
export function deleteSoul(db, id) {
  return db.query("DELETE FROM souls WHERE id = ?").run(Number(id)).changes === 1;
}

/** 正在用这个 soul 的会话；delete 与 set 都靠它判断影响面。 */
export function conversationsUsingSoul(db, soulId) {
  return db
    .query(`SELECT c.id, c.bot_id, t.thread_ts
              FROM conversations c JOIN threads t ON t.id = c.thread_id
             WHERE c.soul_id = ? ORDER BY c.id`)
    .all(Number(soulId));
}

/** 当前会话的身份；没加载或行不存在都回答 null。 */
export function soulForConversation(db, conversationId) {
  return (
    db
      .query(`SELECT s.id, s.name, s.content FROM conversations c JOIN souls s ON s.id = c.soul_id
               WHERE c.id = ?`)
      .get(Number(conversationId)) ?? null
  );
}

export function conversationSoulId(db, conversationId) {
  return db.query("SELECT soul_id FROM conversations WHERE id = ?").get(Number(conversationId))?.soul_id ?? null;
}

/** 换身份：绑上新的，并让下一轮先换掉 harness 会话。 */
export function setConversationSoul(db, conversationId, soulId) {
  return (
    db
      .query("UPDATE conversations SET soul_id = ?, reset_pending = 1 WHERE id = ?")
      .run(soulId == null ? null : Number(soulId), Number(conversationId)).changes === 1
  );
}

export function conversationNeedsReset(db, conversationId) {
  return Boolean(db.query("SELECT 1 FROM conversations WHERE id = ? AND reset_pending = 1").get(Number(conversationId)));
}

/** 让下一轮冷启动。谁置的都一样：换身份、改身份正文、`conversation reload`。 */
export function requestConversationReset(db, conversationId) {
  return db.query("UPDATE conversations SET reset_pending = 1 WHERE id = ?").run(Number(conversationId)).changes === 1;
}

/** 重置做完了：同一个事务里已经清掉 session id，这里只放倒标记。 */
export function clearResetPending(db, conversationId) {
  db.query("UPDATE conversations SET reset_pending = 0 WHERE id = ?").run(Number(conversationId));
}

/** content 改了，正在用它的会话下一轮都得重开（身份变了，旧上下文作废）。 */
export function markSoulChanged(db, soulId) {
  const ids = conversationsUsingSoul(db, soulId).map((row) => row.id);
  if (!ids.length) return [];
  db.query(`UPDATE conversations SET reset_pending = 1 WHERE soul_id = ?`).run(Number(soulId));
  return ids;
}
