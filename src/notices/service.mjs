import { isoAt } from "../shared/time.mjs";
import { withHead } from "./title.mjs";

export const MAX_PROMPT_BYTES = 8 * 1024;
export const REPLY_MODES = new Set(["prompt", "conversation"]);

/** The bare code at the start of a head, if the head has one. */
export function headCode(head) {
  return /^([EN]\d{4}):/.exec(String(head ?? "").trim())?.[1] ?? null;
}

export function truncatePrompt(prompt, limit = MAX_PROMPT_BYTES) {
  const text = String(prompt ?? "");
  if (Buffer.byteLength(text) <= limit) return { prompt: text, truncated: false };
  let length = text.length;
  while (length > 0 && Buffer.byteLength(text.slice(0, length)) > limit) {
    length = Math.floor(length * 0.9);
  }
  return { prompt: text.slice(0, length), truncated: true };
}

export function normalizeReply(reply) {
  const mode = String(reply?.mode ?? "");
  if (!REPLY_MODES.has(mode)) return null;
  if (mode !== "conversation") return { mode };
  const key = String(reply?.key ?? "").trim();
  return key ? { mode, key } : null;
}

export function matchNotice(notices, replyIds = []) {
  const ids = new Set((replyIds ?? []).filter(Boolean).map(String));
  if (!ids.size) return null;
  let best = null;
  for (const notice of Object.values(notices ?? {})) {
    if (!notice.messageId || !ids.has(String(notice.messageId))) continue;
    if (!best || String(notice.sentAt) > String(best.sentAt)) best = notice;
  }
  return best;
}

export function createNoticeService({ state, save, flush = () => {}, adapter, now = () => Date.now(), log = () => {}, db = null }) {
  state.notices = state.notices ?? {};
  state.meta = state.meta ?? {};

  function post(text, { channel = null, group = "", botId = null, thread = null } = {}) {
    return adapter.postNotice(text, { ...(channel ? { channel } : {}), group, thread, ...(botId ? { botId } : {}) });
  }

  async function emit({ head = "", text = "", prompt = "", reply = null, channel = null, group = "", botId = null, thread = null, at = null } = {}) {
    const binding = normalizeReply(reply);
    const bound = binding?.mode === "conversation";
    const body = String(text ?? "").trim();
    if (!String(head ?? "").trim() && !body) throw new Error("notice needs head or text");
    const sentAtMs = at ?? now();
    const shown = withHead(head, body);
    const kept = bound ? { prompt: "", truncated: false } : truncatePrompt(prompt);
    if (kept.truncated) log("warn", "notice-prompt", `truncated to ${MAX_PROMPT_BYTES} bytes`);
    const owner = botId ? String(botId).trim() : null;
    // The relay is about to put something on the platform that only this state can
    // explain later; whatever the state decided before that is written first.
    flush();
    const sent = await post(shown, { channel, group, botId: owner, thread });
    const seq = Number(state.meta.noticeSeq ?? 0) + 1;
    state.meta.noticeSeq = seq;
    const code = headCode(head);
    const notice = {
      id: `ntc-${seq}`,
      platform: adapter.name,
      messageId: sent?.messageId ? String(sent.messageId) : null,
      sentAt: isoAt(sentAtMs),
      ...(code ? { code } : {}),
      ...(owner ? { botId: owner } : {}),
    };
    if (bound) notice.reply = binding;
    else {
      notice.text = shown;
      notice.prompt = kept.prompt;
    }
    state.notices[notice.id] = notice;
    if (db) {
      const seq = Number(String(notice.id).replace(/^ntc-/, ""));
      const boundConv = notice.reply?.key ? conversationIdForKey(db, notice.reply.key) : null;
      db.query("INSERT OR REPLACE INTO notices (id,message_id,sent_at,bot_id,code,text,prompt,bound_conversation_id) VALUES (?,?,?,?,?,?,?,?)")
        .run(seq, String(notice.messageId ?? ""), Date.parse(String(notice.sentAt ?? "")) || now(), owner, code || null, notice.text ?? null, notice.prompt ?? null, boundConv);
    }
    save();
    // The message is already in the channel. If this record were still only in memory
    // when the process died, the notice would come back with a reused id and a match
    // that points at a message nobody stored.
    flush();
    log("info", "notice", notice.id, notice.messageId ?? "-", bound ? `bound:${binding.key}` : `${shown.length} chars`, group || "-");
    return { ...notice, channel: sent?.channel ? String(sent.channel) : null };
  }

  function get(id) {
    return state.notices[id] ?? null;
  }

  function match(replyIds) {
    return matchNotice(state.notices, replyIds);
  }

  return { emit, get, match };
}
