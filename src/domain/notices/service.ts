import { isoAt } from "../../domain/shared/time.ts";
import type { Log } from "../../ports/config.ts";
import type { PlatformAdapter } from "../../ports/platform.ts";
import type { Notice, NoticeEmitInput, NoticeMap } from "../../ports/notice.ts";
import { withHead } from "./title.ts";

export const MAX_PROMPT_BYTES = 8 * 1024;

/** The bare code at the start of a head, if the head has one. */
export function headCode(head: unknown): string | null {
  return /^([EN]\d{4}):/.exec(String(head ?? "").trim())?.[1] ?? null;
}

export function truncatePrompt(prompt: unknown, limit: number = MAX_PROMPT_BYTES) {
  const text = String(prompt ?? "");
  if (Buffer.byteLength(text) <= limit) return { prompt: text, truncated: false };
  let length = text.length;
  while (length > 0 && Buffer.byteLength(text.slice(0, length)) > limit) {
    length = Math.floor(length * 0.9);
  }
  return { prompt: text.slice(0, length), truncated: true };
}

export function matchNotice(notices: NoticeMap | null | undefined, replyIds: unknown[] = []): Notice | null {
  const ids = new Set((replyIds ?? []).filter(Boolean).map(String));
  if (!ids.size) return null;
  let best: Notice | null = null;
  for (const notice of Object.values(notices ?? {})) {
    if (!notice.messageId || !ids.has(String(notice.messageId))) continue;
    if (!best || String(notice.sentAt) > String(best.sentAt)) best = notice;
  }
  return best;
}

export interface NoticesState {
  notices?: NoticeMap;
  meta?: { noticeSeq?: number };
}

export interface NoticeDbWriter {
  query(sql: string): { run(...params: unknown[]): unknown };
}

export interface NoticeServiceDeps {
  state: NoticesState;
  save: () => void;
  flush?: () => void;
  adapter: PlatformAdapter;
  now?: () => number;
  log?: Log;
  db?: NoticeDbWriter | null;
}

export interface NoticeService {
  emit(input?: NoticeEmitInput): Promise<Notice & { channel: string | null }>;
  get(id: string): Notice | null;
  match(replyIds: unknown): Notice | null;
}

export function createNoticeService({ state, save, flush = () => {}, adapter, now = () => Date.now(), log = () => {}, db = null }: NoticeServiceDeps): NoticeService {
  const notices = (state.notices ??= {});
  const meta = (state.meta ??= {});

  function post(text: string, { channel = null, group = "", botId = null, thread = null }: { channel?: string | null; group?: string; botId?: string | null; thread?: string | null } = {}) {
    return adapter.postNotice(text, { ...(channel ? { channel } : {}), group, thread, ...(botId ? { botId } : {}) });
  }

  async function emit({ head = "", text = "", prompt = "", channel = null, group = "", botId = null, thread = null, at = null }: NoticeEmitInput = {}) {
    const body = String(text ?? "").trim();
    if (!String(head ?? "").trim() && !body) throw new Error("notice needs head or text");
    const sentAtMs = at ?? now();
    const shown = withHead(head, body);
    const kept = truncatePrompt(prompt);
    if (kept.truncated) log("warn", "notice-prompt", `truncated to ${MAX_PROMPT_BYTES} bytes`);
    const owner = botId ? String(botId).trim() : null;
    // The relay is about to put something on the platform that only this state can
    // explain later; whatever the state decided before that is written first.
    flush();
    const sent = await post(shown, { channel, group, botId: owner, thread });
    const seq = Number(meta.noticeSeq ?? 0) + 1;
    meta.noticeSeq = seq;
    const code = headCode(head);
    const notice: Notice = {
      id: `ntc-${seq}`,
      platform: adapter.name,
      messageId: sent?.messageId ? String(sent.messageId) : null,
      sentAt: isoAt(sentAtMs),
      ...(code ? { code } : {}),
      ...(owner ? { botId: owner } : {}),
      text: shown,
      prompt: kept.prompt,
    };
    notices[notice.id] = notice;
    if (db) {
      const rowNum = Number(String(notice.id).replace(/^ntc-/, ""));
      db.query("INSERT OR REPLACE INTO notices (id,message_id,sent_at,bot_id,code,text,prompt) VALUES (?,?,?,?,?,?,?)")
        .run(rowNum, String(notice.messageId ?? ""), Date.parse(String(notice.sentAt ?? "")) || now(), owner, code || null, notice.text ?? null, notice.prompt ?? null);
    }
    save();
    // The message is already in the channel. If this record were still only in memory
    // when the process died, the notice would come back with a reused id and a match
    // that points at a message nobody stored.
    flush();
    log("info", "notice", notice.id, notice.messageId ?? "-", `${shown.length} chars`, group || "-");
    return { ...notice, channel: sent?.channel ? String(sent.channel) : null };
  }

  function get(id: string): Notice | null {
    return notices[id] ?? null;
  }

  function match(replyIds: unknown): Notice | null {
    return matchNotice(notices, replyIds as unknown[]);
  }

  return { emit, get, match };
}