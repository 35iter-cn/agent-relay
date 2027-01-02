import type { SqliteDb } from "../../../../infra/sqlite/types.ts";
import type { NoticeRepository } from "../../../application/ports/notices.ts";
import { parseNoticeId, type Notice } from "../../../domain/notices/model.ts";

function fromRow(row: Record<string, unknown>): Notice {
  return {
    id: `ntc-${Number(row.id)}`,
    platform: "slack",
    messageId: row.message_id == null ? null : String(row.message_id),
    channel: row.channel == null ? null : String(row.channel),
    sentAt: new Date(Number(row.sent_at ?? 0)).toISOString(),
    ...(row.code ? { code: String(row.code) } : {}),
    botId: row.bot_id == null ? null : String(row.bot_id),
    text: String(row.text ?? ""),
    prompt: String(row.prompt ?? ""),
  };
}

export class NoticeStore implements NoticeRepository {
  constructor(private readonly db: SqliteDb) {}

  insert(notice: Notice, sentAtMs: number): void {
    const seq = parseNoticeId(notice.id);
    if (seq == null) throw new Error(`bad notice id: ${notice.id}`);
    this.db
      .query(
        `INSERT INTO notices (id, message_id, sent_at, bot_id, code, text, prompt, channel)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        seq,
        notice.messageId ?? "",
        sentAtMs,
        notice.botId ?? null,
        notice.code ?? null,
        notice.text,
        notice.prompt,
        notice.channel ?? null,
      );
  }

  get(id: string): Notice | null {
    const seq = parseNoticeId(id);
    if (seq == null) return null;
    const row = this.db.query("SELECT * FROM notices WHERE id = ?").get(seq);
    return row ? fromRow(row) : null;
  }

  byMessageId(messageId: string): Notice | null {
    const row = this.db
      .query("SELECT * FROM notices WHERE message_id = ? ORDER BY sent_at DESC LIMIT 1")
      .get(messageId);
    return row ? fromRow(row) : null;
  }

  all(): Notice[] {
    return this.db.query("SELECT * FROM notices ORDER BY id").all().map(fromRow);
  }

  match(replyIds?: string[] | null): Notice | null {
    const ids = new Set((replyIds ?? []).filter(Boolean).map(String));
    if (!ids.size) return null;
    const rows = this.db.query("SELECT * FROM notices ORDER BY sent_at DESC").all();
    for (const row of rows) {
      if (row.message_id != null && ids.has(String(row.message_id))) return fromRow(row);
    }
    return null;
  }

  nextSeq(): number {
    const row = this.db.query("SELECT COALESCE(MAX(id), 0) AS max FROM notices").get() as {
      max: number;
    };
    return Number(row?.max ?? 0) + 1;
  }
}
