import type { SqliteDb } from "../../application/contracts/storage.ts";

export function ensureThread(
  db: SqliteDb,
  {
    threadTs,
    channel = null,
    origin = "user",
    rootText = null,
    at = Date.now(),
  }: {
    threadTs?: unknown;
    channel?: unknown;
    origin?: string;
    rootText?: unknown;
    at?: number;
  } = {},
): number {
  const ts = String(threadTs ?? "");
  if (!ts) throw new Error("ensureThread needs threadTs");
  const held = db.query("SELECT id, channel, root_text FROM threads WHERE thread_ts = ?").get(ts);
  if (held) {
    // The row that arrived first may lack channel or root text (e.g. the conversation landed before the message); fill in, never overwrite existing values
    if (channel && !held.channel)
      db.query("UPDATE threads SET channel = ? WHERE id = ?").run(String(channel), Number(held.id));
    if (rootText && !held.root_text)
      db.query("UPDATE threads SET root_text = ? WHERE id = ?").run(
        String(rootText),
        Number(held.id),
      );
    return Number(held.id);
  }
  return Number(
    db
      .query(
        "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
      )
      .run(
        ts,
        channel == null ? "" : String(channel),
        origin,
        rootText == null ? null : String(rootText),
        at,
        at,
      ).lastInsertRowid,
  );
}

export function ensureConversation(
  db: SqliteDb,
  { threadId, botId, at = Date.now() }: { threadId?: unknown; botId?: unknown; at?: number } = {},
): number {
  const tid = Number(threadId);
  const bot = String(botId ?? "pi");
  const held = db
    .query("SELECT id FROM conversations WHERE thread_id = ? AND bot_id = ?")
    .get(tid, bot);
  if (held) return Number(held.id);
  return Number(
    db
      .query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)")
      .run(tid, bot, at).lastInsertRowid,
  );
}

/**
 * The notice record, written before the flush that makes it survive: the platform
 * message is already out when the relay stores it, so a crash between the two must
 * leave a row, not a reused id.
 */

export function setAgentSession(
  db: SqliteDb,
  conversationId: unknown,
  sessionId: unknown,
): boolean {
  const id = Number(conversationId);
  const value = sessionId == null ? null : String(sessionId);
  const result = db
    .query("UPDATE conversations SET agent_session_id = ? WHERE id = ?")
    .run(value, id);
  return result.changes === 1;
}

/** The loop round's own harness handle; a schedule landing back on this round resumes through it. */

export function touchThread(db: SqliteDb, threadId: unknown, at: number = Date.now()): void {
  db.query("UPDATE threads SET last_msg_at = max(IFNULL(last_msg_at,0), ?) WHERE id = ?").run(
    Number(at),
    Number(threadId),
  );
}

/**
 * When a conversation round comes in, land this round's conversation as a row. Only accepts
 * `slack-<ts>-<bot>`: loop rounds and notices land via their own paths, so this skips them as-is.
 */

interface RememberConversationJob {
  key?: unknown;
  createdAt?: unknown;
  inbound?: { channel?: unknown; rootText?: unknown; botId?: unknown } | null;
}

export function rememberConversation(
  db: SqliteDb,
  job: unknown,
  { origin = "user" }: { origin?: string } = {},
): { threadId: number; conversationId: number } | null {
  const source = (job ?? {}) as RememberConversationJob;
  const key = String(source.key ?? "");
  if (!key) return null;
  const match = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(key);
  const round = /^(.+)-r(\d+)$/.exec(key);
  if (round) return null;
  const threadTs = match ? `${match[1].slice(0, 10)}.${match[1].slice(10)}` : key;
  const botId = match
    ? match[2]
    : (/^slack-\d+-([a-z][a-z0-9-]*)$/.exec(key)?.[1] ?? String(source.inbound?.botId ?? "pi"));
  const at = Date.parse(String(source.createdAt ?? "")) || Date.now();
  const inbound = source.inbound ?? {};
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

export function saveConversationFields(
  db: SqliteDb,
  conversationId: unknown,
  fields: Record<string, unknown>,
): boolean {
  const id = Number(conversationId);
  if (!Number.isFinite(id)) return false;
  const allowed = [
    "agent_session_id",
    "harness_session_file",
    "delivery_ctx",
    "notice_id",
    "reset_reason",
    "reset_session",
    "root_message_id",
    "session",
  ];
  const names = Object.keys(fields).filter((name) => allowed.includes(name));
  if (!names.length) return false;
  const values = names.map((name) => {
    const value = fields[name];
    if (value === undefined) return null;
    return value === null
      ? null
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  });
  const result = db
    .query(`UPDATE conversations SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE id = ?`)
    .run(...(values as Array<string | null>), id);
  return result.changes === 1;
}

export function setConversationHarnessFile(
  db: SqliteDb,
  conversationId: unknown,
  file: unknown,
): boolean {
  return saveConversationFields(db, conversationId, { harness_session_file: file ?? null });
}

export function setThreadSpeakers(db: SqliteDb, threadTs: unknown, botIds: unknown[]): void {
  const ts = String(threadTs ?? "");
  if (!ts) return;
  db.transaction(() => {
    db.query("DELETE FROM thread_speakers WHERE thread_ts = ?").run(ts);
    const insert = db.prepare(
      "INSERT OR REPLACE INTO thread_speakers (thread_ts,bot_id) VALUES (?,?)",
    );
    for (const bot of [...new Set((botIds ?? []).map(String))]) insert.run(ts, bot);
  })();
}

export function saveThreadRelayHop(
  db: SqliteDb,
  threadTs: unknown,
  hop: { ts?: unknown; count?: unknown; noticed?: unknown } | null | undefined,
): void {
  const ts = String(threadTs ?? "");
  if (!ts || !hop) return;
  const text = hop.ts == null ? null : String(hop.ts);
  const numeric = Number.isInteger(Number(text)) ? Number(text) : 0;
  db.query(
    "INSERT OR REPLACE INTO thread_relay_hops (thread_ts,count,ts,ts_text,noticed) VALUES (?,?,?,?,?)",
  ).run(ts, Number(hop.count ?? 0), numeric, text, hop.noticed ? 1 : 0);
}

export function deleteThreadRelayHop(db: SqliteDb, threadTs: unknown): void {
  db.query("DELETE FROM thread_relay_hops WHERE thread_ts = ?").run(String(threadTs ?? ""));
}

/** After a loop round sends its result out, that message is the thread this round opened; schedule landing spots rely on it. */
