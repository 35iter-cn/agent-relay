import { isoAt } from "../../domain/shared/time.ts";
import type { Log } from "../contracts/config.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Notice, NoticeEmitInput, NoticeMap } from "../../domain/notices/types.ts";
import { withHead } from "../../domain/notices/title.ts";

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

export function matchNotice(
  notices: NoticeMap | null | undefined,
  replyIds: unknown[] = [],
): Notice | null {
  const ids = new Set((replyIds ?? []).filter(Boolean).map(String));
  if (!ids.size) return null;
  let best: Notice | null = null;
  for (const notice of Object.values(notices ?? {})) {
    if (!notice.messageId || !ids.has(String(notice.messageId))) continue;
    if (!best || String(notice.sentAt) > String(best.sentAt)) best = notice;
  }
  return best;
}

/** The notice rows live in SQLite; the service only asks the store for one row or the next id. */
export interface NoticeStore {
  insert(notice: Notice, sentAtMs: number): void;
  get(id: string): Notice | null;
  match(replyIds: unknown): Notice | null;
  nextSeq(): number;
}

export interface NoticeServiceDeps {
  store: NoticeStore;
  adapter: PlatformAdapter;
  now?: () => number;
  log?: Log;
}

export class NoticeService {
  private readonly store: NoticeStore;
  private readonly adapter: PlatformAdapter;
  private readonly now: () => number;
  private readonly log: Log;

  constructor({ store, adapter, now = () => Date.now(), log = () => {} }: NoticeServiceDeps) {
    this.store = store;
    this.adapter = adapter;
    this.now = now;
    this.log = log;
  }

  async emit({
    head = "",
    text = "",
    prompt = "",
    channel = null,
    group = "",
    botId = null,
    thread = null,
    at = null,
  }: NoticeEmitInput = {}): Promise<Notice & { channel: string | null }> {
    const body = String(text ?? "").trim();
    if (!String(head ?? "").trim() && !body) throw new Error("notice needs head or text");
    const sentAtMs = at ?? this.now();
    const shown = withHead(head, body);
    const kept = truncatePrompt(prompt);
    if (kept.truncated) this.log("warn", "notice-prompt", `truncated to ${MAX_PROMPT_BYTES} bytes`);
    const owner = botId ? String(botId).trim() : null;
    const sent = await this.adapter.postNotice(shown, {
      ...(channel ? { channel } : {}),
      group,
      thread,
      ...(owner ? { botId: owner } : {}),
    });
    const seq = this.store.nextSeq();
    const code = headCode(head);
    const notice: Notice = {
      id: `ntc-${seq}`,
      platform: this.adapter.name,
      messageId: sent?.messageId ? String(sent.messageId) : null,
      sentAt: isoAt(sentAtMs),
      ...(code ? { code } : {}),
      ...(owner ? { botId: owner } : {}),
      text: shown,
      prompt: kept.prompt,
    };
    this.store.insert(notice, sentAtMs);
    this.log(
      "info",
      "notice",
      notice.id,
      notice.messageId ?? "-",
      `${shown.length} chars`,
      group || "-",
    );
    return { ...notice, channel: sent?.channel ? String(sent.channel) : null };
  }

  get(id: string): Notice | null {
    return this.store.get(id);
  }

  match(replyIds: unknown): Notice | null {
    return this.store.match(replyIds);
  }
}

export function createNoticeService(deps: NoticeServiceDeps): NoticeService {
  return new NoticeService(deps);
}
