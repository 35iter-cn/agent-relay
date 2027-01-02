import type { SqliteDb } from "../infra/sqlite/types.ts";

export interface SoulRecord {
  id: number;
  name: string;
  content: string;
  createdBy: string | null;
  createdAt: number | null;
  updatedAt: number;
}

function toSoul(row: Record<string, unknown>): SoulRecord {
  return {
    id: Number(row.id ?? 0),
    name: String(row.name ?? ""),
    content: String(row.content ?? ""),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt: row.created_at == null ? null : Number(row.created_at),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export class SoulStore {
  constructor(private readonly db: SqliteDb) {}

  list(): SoulRecord[] {
    return this.db
      .query(
        "SELECT id, name, content, created_by, created_at, updated_at FROM souls ORDER BY name",
      )
      .all()
      .map(toSoul);
  }

  byName(name: string): SoulRecord | null {
    const row = this.db.query("SELECT * FROM souls WHERE name = ?").get(name);
    return row ? toSoul(row) : null;
  }

  upsert(input: { name: string; content: string; createdBy?: string | null; at?: number }): {
    id: number;
    created: boolean;
    changed: boolean;
  } {
    const existing = this.byName(input.name);
    const at = input.at ?? Date.now();
    if (existing) {
      if (existing.content === input.content)
        return { id: existing.id, created: false, changed: false };
      this.db
        .query("UPDATE souls SET content = ?, updated_at = ? WHERE id = ?")
        .run(input.content, at, existing.id);
      return { id: existing.id, created: false, changed: true };
    }
    const result = this.db
      .query(
        "INSERT INTO souls (name, content, created_by, created_at, updated_at) VALUES (?,?,?,?,?)",
      )
      .run(input.name, input.content, input.createdBy ?? null, at, at);
    return { id: Number(result.lastInsertRowid), created: true, changed: true };
  }

  bindConversation(conversationId: number, soulId: number | null): boolean {
    const result = this.db
      .query(
        "UPDATE conversations SET soul_id = ?, reset_pending = 1, agent_session_id = NULL WHERE id = ?",
      )
      .run(soulId, conversationId);
    if (result.changes > 0) {
      this.db
        .query("UPDATE turns SET agent_session_id = NULL WHERE conversation_id = ?")
        .run(conversationId);
    }
    return result.changes === 1;
  }

  delete(id: number): boolean {
    this.db.query("UPDATE conversations SET soul_id = NULL WHERE soul_id = ?").run(id);
    return this.db.query("DELETE FROM souls WHERE id = ?").run(id).changes === 1;
  }

  conversationsUsing(soulId: number): Array<{ id: number }> {
    return this.db
      .query("SELECT id FROM conversations WHERE soul_id = ? ORDER BY id")
      .all(soulId)
      .map((row) => ({ id: Number(row.id) }));
  }

  forConversation(conversationId: number): SoulRecord | null {
    const row = this.db
      .query(`SELECT s.* FROM conversations c JOIN souls s ON s.id = c.soul_id WHERE c.id = ?`)
      .get(conversationId);
    return row ? toSoul(row) : null;
  }

  idForConversation(conversationId: number): number | null {
    const row = this.db
      .query("SELECT soul_id FROM conversations WHERE id = ?")
      .get(conversationId) as { soul_id: number | null } | null;
    return row?.soul_id == null ? null : Number(row.soul_id);
  }

  markSoulChanged(soulId: number): number[] {
    const ids = this.conversationsUsing(soulId).map((row) => row.id);
    if (!ids.length) return [];
    this.db.query("UPDATE conversations SET reset_pending = 1 WHERE soul_id = ?").run(soulId);
    for (const id of ids) {
      this.db.query("UPDATE turns SET agent_session_id = NULL WHERE conversation_id = ?").run(id);
      this.db.query("UPDATE conversations SET agent_session_id = NULL WHERE id = ?").run(id);
    }
    return ids;
  }
}
