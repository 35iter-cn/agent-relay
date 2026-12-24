import {
  ensureConversation,
  ensureThread,
  rememberConversation,
  saveConversationFields,
  setAgentSession,
  setThreadSpeakers,
  touchThread,
} from "./write.ts";
import { conversationIdForKey, parseRoundKey, roundFor } from "./queries.ts";
import { iso } from "./mappers.ts";

export function createConversationRepository(db: any, { hydrateConv, raw, jobs, botIdFromKey }: { hydrateConv: any; raw: any; jobs: any; botIdFromKey: any }) {
  const convs = {
    resolveKey(key: string) {
      if (!key) return null;
      const parsedRound = parseRoundKey(key);
      if (parsedRound) {
        const round = roundFor(db, parsedRound.loopId, parsedRound.round);
        if (round) return { kind: "round" as const };
      }
      const slack = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(key);
      if (slack) {
        const threadTs = `${slack[1].slice(0, 10)}.${slack[1].slice(10)}`;
        const row = db
          .query(`SELECT c.*, t.thread_ts, t.channel, t.root_text, t.last_msg_at, t.id AS t_id
                    FROM conversations c JOIN threads t ON t.id = c.thread_id
                   WHERE t.thread_ts = ? AND c.bot_id = ?`)
          .get(threadTs, slack[2]);
        if (row) return { kind: "conv" as const, row, key };
        const thread = db.query("SELECT * FROM threads WHERE thread_ts = ?").get(threadTs);
        if (thread) {
          const conv = db.query("SELECT * FROM conversations WHERE thread_id = ? AND bot_id = ?").get(thread.id, slack[2]);
          if (conv) return { kind: "conv" as const, row: { ...conv, thread_ts: thread.thread_ts, channel: thread.channel, root_text: thread.root_text, last_msg_at: thread.last_msg_at, t_id: thread.id }, key };
        }
        return null;
      }
      const row = db
        .query(`SELECT c.*, t.thread_ts, t.channel, t.root_text, t.last_msg_at, t.id AS t_id
                  FROM conversations c JOIN threads t ON t.id = c.thread_id
                 WHERE t.thread_ts = ? ORDER BY c.id LIMIT 1`)
        .get(key);
      if (row) return { kind: "conv" as const, row, key };
      return null;
    },
    hydrate(key: string, resolved: any) {
      if (!resolved) return null;
      if (resolved.kind === "round") {
        const parsed = parseRoundKey(key)!;
        const round = roundFor(db, parsed.loopId, parsed.round);
        if (!round) return null;
        const thread = round.thread_id != null ? db.query("SELECT * FROM threads WHERE id = ?").get(round.thread_id) : null;
        const roundJobSession = db.query("SELECT session FROM jobs WHERE key = ? ORDER BY id DESC LIMIT 1").get(key)?.session;
        const entry: any = {
          key,
          loopRoundId: Number(round.id),
          loopId: round.loop_id,
          round: Number(round.round),
          session: roundJobSession ?? `slack-${round.loop_id}-r${round.round}`,
          rootText: thread?.root_text ?? `${round.loop_id} round ${round.round}`,
          lastMsgTs: iso(round.started_at),
          messageId: thread?.thread_ts ?? null,
          activeJob: jobs.activeForKey(key),
          channel: thread?.channel ?? null,
          harnessSessionId: round.agent_session_id ?? null,
        };
        if (round.harness_session_file) entry.harnessSessionFile = round.harness_session_file;
        if (round.thread_id != null) entry.threadId = Number(round.thread_id);
        return entry;
      }
      const row = resolved.row;
      const entry: any = {
        key,
        conversationId: Number(row.id),
        threadId: Number(row.t_id ?? row.thread_id),
        botId: row.bot_id,
        session: row.session ?? key,
        rootText: row.root_text ?? null,
        lastMsgTs: iso(row.last_msg_at),
        messageId: row.root_message_id ?? null,
        activeJob: jobs.activeForKey(key),
        channel: row.channel ?? null,
        harnessSessionId: row.agent_session_id ?? null,
      };
      if (row.harness_session_file) entry.harnessSessionFile = row.harness_session_file;
      if (row.delivery_ctx) entry.deliveryCtx = JSON.parse(row.delivery_ctx);
      if (row.notice_id) entry.noticeId = row.notice_id;
      if (row.reset_reason) entry.resetReason = row.reset_reason;
      if (row.reset_session) entry.resetSession = row.reset_session;
      return entry;
    },
    persist(target: any) {
      const key = String(target.key ?? "");
      if (parseRoundKey(key)) {
        const parsed = parseRoundKey(key)!;
        const round = roundFor(db, parsed.loopId, parsed.round);
        if (!round) return;
        if (target.messageId && !round.thread_id) {
          const threadId = ensureThread(db, { threadTs: target.messageId, channel: target.channel ?? null, origin: "loop_result", at: Date.now() });
          db.query("UPDATE loop_rounds SET thread_id = ? WHERE id = ?").run(threadId, round.id);
          target.threadId = Number(threadId);
          if (target.channel) db.query("UPDATE threads SET channel = ? WHERE id = ?").run(String(target.channel), threadId);
        } else if (round.thread_id) {
          db.query("UPDATE threads SET channel = COALESCE(?, channel), root_text = COALESCE(?, root_text) WHERE id = ?").run(target.channel ?? null, target.rootText ?? null, round.thread_id);
          if (target.messageId) db.query("UPDATE loop_rounds SET thread_id = (SELECT id FROM threads WHERE thread_ts = ?) WHERE id = ?").run(String(target.messageId), round.id);
        }
        db.query("UPDATE loop_rounds SET agent_session_id = ?, harness_session_file = ? WHERE id = ?").run(
          target.harnessSessionId ?? null, target.harnessSessionFile ?? null, round.id,
        );
        return;
      }
      const id = target.conversationId != null ? Number(target.conversationId) : conversationIdForKey(db, key);
      if (id == null) return;
      saveConversationFields(db, id, {
        agent_session_id: target.harnessSessionId ?? null,
        harness_session_file: target.harnessSessionFile ?? null,
        delivery_ctx: target.deliveryCtx ?? null,
        notice_id: target.noticeId ?? null,
        reset_reason: "resetReason" in target ? target.resetReason ?? null : undefined,
        reset_session: "resetSession" in target ? target.resetSession ?? null : undefined,
        root_message_id: target.messageId ?? null,
        session: target.session ?? null,
      });
      if (target.threadId != null) {
        db.query("UPDATE threads SET channel = COALESCE(?, channel), root_text = COALESCE(?, root_text), last_msg_at = COALESCE(?, last_msg_at) WHERE id = ?").run(
          target.channel ?? null,
          target.rootText ?? null,
          Date.parse(String(target.lastMsgTs ?? "")) || null,
          Number(target.threadId),
        );
      }
    },
    get(key: any) {
      const text = String(key ?? "");
      if (!text) return null;
      const resolved = convs.resolveKey(text);
      const entry = convs.hydrate(text, resolved);
      if (!entry) return null;
      return hydrateConv(text, entry);
    },
    ensure(key: any, defaults: any = {}) {
      const text = String(key ?? "");
      if (!text) return null;
      const existing = convs.get(text);
      if (existing) return existing;
      if (parseRoundKey(text)) return null;
      const slack = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(text);
      const threadTs = slack ? `${slack[1].slice(0, 10)}.${slack[1].slice(10)}` : text;
      const botId = slack ? slack[2] : botIdFromKey(text) ?? (defaults.botId || "pi");
      const at = Date.parse(String(defaults.lastMsgTs ?? "")) || Date.now();
      const threadId = ensureThread(db, { threadTs, channel: defaults.channel ?? null, origin: defaults.origin ?? "user", rootText: defaults.rootText ?? null, at });
      const conversationId = ensureConversation(db, { threadId, botId, at });
      const resolved = convs.resolveKey(text);
      const entry = convs.hydrate(text, resolved);
      if (!entry) return null;
      entry.conversationId = conversationId;
      return hydrateConv(text, entry);
    },
    set(key: any, value: any) {
      const entry = convs.ensure(key, value);
      if (!entry) return null;
      const plain = raw(value);
      for (const field of ["session", "rootText", "lastMsgTs", "messageId", "channel", "harnessSessionId", "harnessSessionFile", "deliveryCtx", "noticeId", "resetReason", "resetSession"]) {
        if (field in plain && plain[field] !== undefined) (entry as any)[field] = plain[field];
      }
      return entry;
    },
    list() {
      const out: any[] = [];
      const rows = db.query(`SELECT c.id, c.bot_id, c.thread_id, t.thread_ts, t.id AS t_id
                               FROM conversations c JOIN threads t ON t.id = c.thread_id ORDER BY c.id`).all();
      for (const row of rows) {
        const slack = db.query("SELECT * FROM threads WHERE id = ?").get(row.thread_id);
        const key = row.thread_ts && /^\d{10}\.\d+$/.test(String(row.thread_ts))
          ? `slack-${String(row.thread_ts).replaceAll(".", "")}-${row.bot_id}`
          : String(row.thread_ts);
        const entry = convs.hydrate(key, convs.resolveKey(key));
        if (entry) out.push(hydrateConv(key, entry));
      }
      const rounds = db.query("SELECT loop_id, round FROM loop_rounds ORDER BY id").all();
      for (const round of rounds) {
        const key = `${round.loop_id}-r${round.round}`;
        const entry = convs.hydrate(key, { kind: "round" });
        if (entry) out.push(hydrateConv(key, entry));
      }
      return out;
    },
    channelMap(): Record<string, { channel: string | null }> {
      const out: Record<string, { channel: string | null }> = {};
      for (const entry of convs.list()) out[entry.key] = { channel: entry.channel ?? null };
      return out;
    },
    delete(key: any) {
      const text = String(key ?? "");
      const parsed = parseRoundKey(text);
      if (parsed) {
        db.query("DELETE FROM loop_rounds WHERE loop_id = ? AND round = ?").run(parsed.loopId, parsed.round);
        return;
      }
      const resolved = convs.resolveKey(text);
      if (resolved?.kind === "conv") db.query("DELETE FROM conversations WHERE id = ?").run(Number(resolved.row.id));
    },
    prune(nowMs: number, retentionMs: number): { dropped: number; threads: number } {
      const cutoff = nowMs - retentionMs;
      const stale = db
        .query(`SELECT c.id FROM conversations c JOIN threads t ON t.id = c.thread_id
                 WHERE (t.last_msg_at IS NOT NULL AND t.last_msg_at < ?)
                   AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.conversation_id = c.id AND j.status IN ('running','retrying','answered'))`)
        .all(cutoff);
      for (const row of stale) db.query("DELETE FROM conversations WHERE id = ?").run(row.id);
      const dropped = stale.length;
      const staleSpeak = db.query("SELECT thread_ts FROM thread_speakers").all().filter((row: any) => {
        const thread = db.query("SELECT last_msg_at FROM threads WHERE thread_ts = ?").get(row.thread_ts);
        if (!thread) return false;
        return thread.last_msg_at != null && thread.last_msg_at < cutoff;
      });
      for (const row of staleSpeak) db.query("DELETE FROM thread_speakers WHERE thread_ts = ?").run(row.thread_ts);
      return { dropped, threads: staleSpeak.length };
    },
  };


  return convs;
}
