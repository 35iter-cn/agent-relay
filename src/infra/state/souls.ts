/**
 * Reads and writes for the souls table. The soul library is global; a conversation only remembers
 * on its own row which one it is using (`conversations.soul_id`) and whether the next round must
 * swap the session first (`conversations.reset_pending`).
 *
 * The cold-start flag does not belong to souls: changing identity, editing an identity's content,
 * and `conversation reload` all set the same column, so these functions are not named soulReset.
 *
 * There is no "whole state" here: every function answers with one row, and the caller gets the table's shape.
 */

export function listSouls(db: any): any[] {
  return db
    .query("SELECT id, name, content, created_by, created_at, updated_at FROM souls ORDER BY name")
    .all();
}

export function soulByName(db: any, name: unknown): any {
  return db.query("SELECT * FROM souls WHERE name = ?").get(String(name ?? "")) ?? null;
}

export function soulById(db: any, id: any): any {
  return db.query("SELECT * FROM souls WHERE id = ?").get(Number(id)) ?? null;
}

/**
 * Same name means update: id and created_by stay put, only content and updated_at change.
 * @returns {{ id: number, created: boolean }}
 */
export function upsertSoul(db: any, { name, content, createdBy = null, at = Date.now() }: { name: string; content: string; createdBy?: any; at?: number }): { id: number; created: boolean; changed: boolean } {
  const existing = soulByName(db, name);
  if (existing) {
    // The same body is not a change: no need to reopen the session for it.
    if (existing.content === String(content)) return { id: existing.id, created: false, changed: false };
    db.query("UPDATE souls SET content = ?, updated_at = ? WHERE id = ?").run(String(content), Number(at), existing.id);
    return { id: existing.id, created: false, changed: true };
  }
  const row = db
    .query("INSERT INTO souls (name, content, created_by, created_at, updated_at) VALUES (?,?,?,?,?)")
    .run(String(name), String(content), createdBy, Number(at), Number(at));
  return { id: Number(row.lastInsertRowid), created: true, changed: true };
}

/** @returns {boolean} true only when a row was deleted; a missing name is checked by the caller first. */
export function deleteSoul(db: any, id: any): boolean {
  return db.query("DELETE FROM souls WHERE id = ?").run(Number(id)).changes === 1;
}

/** Conversations currently using this soul; delete and set both rely on it to gauge the impact. */
export function conversationsUsingSoul(db: any, soulId: any): any[] {
  return db
    .query(`SELECT c.id, c.bot_id, t.thread_ts
              FROM conversations c JOIN threads t ON t.id = c.thread_id
             WHERE c.soul_id = ? ORDER BY c.id`)
    .all(Number(soulId));
}

/** The conversation's current identity; null whether nothing is loaded or the row is missing. */
export function soulForConversation(db: any, conversationId: any): any {
  return (
    db
      .query(`SELECT s.id, s.name, s.content FROM conversations c JOIN souls s ON s.id = c.soul_id
               WHERE c.id = ?`)
      .get(Number(conversationId)) ?? null
  );
}

export function conversationSoulId(db: any, conversationId: any): any {
  return db.query("SELECT soul_id FROM conversations WHERE id = ?").get(Number(conversationId))?.soul_id ?? null;
}

/** Change identity: bind the new one and make the next round swap the harness session first. */
export function setConversationSoul(db: any, conversationId: any, soulId: any): boolean {
  return (
    db
      .query("UPDATE conversations SET soul_id = ?, reset_pending = 1 WHERE id = ?")
      .run(soulId == null ? null : Number(soulId), Number(conversationId)).changes === 1
  );
}

export function conversationNeedsReset(db: any, conversationId: any): boolean {
  return Boolean(db.query("SELECT 1 FROM conversations WHERE id = ? AND reset_pending = 1").get(Number(conversationId)));
}

/** Make the next round cold-start. Whoever sets it is the same: identity change, edited identity content, `conversation reload`. */
export function requestConversationReset(db: any, conversationId: any): boolean {
  return db.query("UPDATE conversations SET reset_pending = 1 WHERE id = ?").run(Number(conversationId)).changes === 1;
}

/** The reset is done: the session id was already cleared in the same transaction; here we only drop the flag. */
export function clearResetPending(db: any, conversationId: any): void {
  db.query("UPDATE conversations SET reset_pending = 0 WHERE id = ?").run(Number(conversationId));
}

/** When content changes, every conversation using it must reopen next round (the identity changed; old context is void). */
export function markSoulChanged(db: any, soulId: any): number[] {
  const ids = conversationsUsingSoul(db, soulId).map((row) => row.id);
  if (!ids.length) return [];
  db.query(`UPDATE conversations SET reset_pending = 1 WHERE soul_id = ?`).run(Number(soulId));
  return ids;
}
