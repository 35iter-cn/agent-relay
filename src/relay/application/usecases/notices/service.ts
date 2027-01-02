import type { SendSlackNotice } from "../../ports/slack.ts";
import { PLATFORM } from "../../../../infra/config/types.ts";
import { isoAt } from "../../../../shared/time.ts";
import { log } from "../../../../shared/log.ts";
import {
  headCode,
  MAX_PROMPT_BYTES,
  truncatePrompt,
  withHead,
  type Notice,
  type NoticeInput,
} from "../../../domain/notices/model.ts";
import type { NoticeRepository } from "../../ports/notices.ts";
import { now } from "../../../../shared/clock.ts";

export class NoticeService {
  constructor(
    private readonly noticeStore: NoticeRepository,
    private readonly sendSlackNotice: SendSlackNotice,
  ) {}

  async emit(input: NoticeInput = {}): Promise<Notice> {
    const head = String(input.head ?? "");
    const body = String(input.text ?? "").trim();
    if (!head.trim() && !body) throw new Error("notice needs head or text");
    const sentAtMs = input.at ?? now();
    const shown = withHead(head, body);
    const kept = truncatePrompt(input.prompt);
    if (kept.truncated) log("warn", "notice-prompt", `truncated to ${MAX_PROMPT_BYTES} bytes`);
    const owner = input.botId ? String(input.botId).trim() : null;
    const sent = await this.sendSlackNotice.execute(shown, {
      ...(input.channel ? { channel: input.channel } : {}),
      group: input.group ?? "",
      thread: input.thread ?? null,
      ...(owner ? { botId: owner } : {}),
    });
    const notice: Notice = {
      id: `ntc-${this.noticeStore.nextSeq()}`,
      platform: PLATFORM,
      messageId: sent?.messageId ? String(sent.messageId) : null,
      channel: sent?.channel ? String(sent.channel) : null,
      sentAt: isoAt(sentAtMs),
      ...(headCode(head) ? { code: headCode(head)! } : {}),
      ...(owner ? { botId: owner } : {}),
      text: shown,
      prompt: kept.prompt,
    };
    this.noticeStore.insert(notice, sentAtMs);
    log(
      "info",
      "notice",
      notice.id,
      notice.messageId ?? "-",
      `${shown.length} chars`,
      input.group || "-",
    );
    return notice;
  }

  get(id: string): Notice | null {
    return this.noticeStore.get(id);
  }

  match(replyIds?: string[] | null): Notice | null {
    return this.noticeStore.match(replyIds);
  }

  byMessageId(messageId: string): Notice | null {
    return this.noticeStore.byMessageId(messageId);
  }

  all(): Notice[] {
    return this.noticeStore.all();
  }
}
