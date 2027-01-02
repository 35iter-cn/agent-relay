import type { SqliteDb } from "../infra/sqlite/types.ts";
import { MetaStore } from "../infra/meta.ts";

export interface SlackState {
  meta: MetaStore;
  notices: {
    byMessageId(messageId: string): { botId: string | null; messageId: string | null } | null;
  };
  convs: {
    get(key: string): { channel: string | null } | null;
  };
}

export function createSlackState(db: SqliteDb): SlackState {
  const meta = new MetaStore(db);
  return {
    meta,
    notices: {
      byMessageId(messageId: string) {
        const row = db
          .query(
            "SELECT bot_id, message_id FROM notices WHERE message_id = ? ORDER BY sent_at DESC LIMIT 1",
          )
          .get(messageId) as { bot_id: string | null; message_id: string | null } | null;
        return row ? { botId: row.bot_id ?? null, messageId: row.message_id ?? null } : null;
      },
    },
    convs: {
      get(key: string) {
        const match = /^slack-(\d+)-([a-z][a-z0-9-]{0,15})$/.exec(String(key ?? ""));
        if (!match) return null;
        const digits = match[1];
        const botId = match[2];
        const row = db
          .query(
            `SELECT t.channel FROM conversations c JOIN threads t ON t.id = c.thread_id
             WHERE c.bot_id = ? AND replace(t.thread_ts, '.', '') = ? LIMIT 1`,
          )
          .get(botId, digits) as { channel: string | null } | null;
        return row ? { channel: row.channel ?? null } : null;
      },
    },
  };
}
