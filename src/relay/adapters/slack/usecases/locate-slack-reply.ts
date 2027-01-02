import { errorMessage } from "../../../../shared/errors.ts";
import { log } from "../../../../shared/log.ts";
import type { ReplyTarget } from "../../../../shared/messaging.ts";
import type { SlackApiResult, SlackContext, SlackMessage } from "../types.ts";
import type { SlackWorkspace } from "../workspace.ts";

const LOCATE_SKEW_MS = 5_000;
const LOCATE_MIN_CHARS = 24;
const LOCATE_LIMIT = 50;

export function normalizeForMatch(text: unknown): string {
  return String(text ?? "").replace(/[^\p{L}\p{N}]+/gu, "");
}

export class LocateSlackReply {
  constructor(private readonly slackWorkspace: SlackWorkspace) {}

  async execute(
    ctx: ReplyTarget,
    { text, since }: { text?: string; since?: number } = {},
  ): Promise<string | null> {
    const slackCtx = ctx as SlackContext;
    const thread = slackCtx?.replyTo ?? slackCtx?.thread ?? slackCtx?.messageId ?? null;
    const wanted = normalizeForMatch(text);
    if (!thread || wanted.length < LOCATE_MIN_CHARS) return null;
    const bot = this.slackWorkspace.botOf(slackCtx?.botId);
    const token = bot?.botToken ?? null;
    if (!token) {
      log("warn", "locate-reply", `no bot token for ${slackCtx?.botId ?? "unknown"}`);
      return null;
    }
    const startedAt = Number(since);
    const oldest = Number.isFinite(startedAt)
      ? Math.max(0, Math.floor((startedAt - LOCATE_SKEW_MS) / 1000))
      : 0;
    try {
      const messages = await this.threadMessages(
        thread,
        oldest,
        slackCtx?.channel ?? this.slackWorkspace.defaultChannel,
        token,
      );
      const hit = messages.find(
        (message) => message?.bot_id && normalizeForMatch(message.text) === wanted,
      );
      return hit?.ts ?? null;
    } catch (error) {
      log("warn", "locate-reply", errorMessage(error));
      return null;
    }
  }

  private async threadMessages(
    thread: string,
    oldest: number,
    channel: string | null,
    token: string,
  ): Promise<SlackMessage[]> {
    const res = await this.slackWorkspace.fetchFn("https://slack.com/api/conversations.replies", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: new URLSearchParams({
        channel: channel as string,
        ts: thread,
        oldest: String(oldest),
        inclusive: "true",
        limit: String(LOCATE_LIMIT),
      }).toString(),
    });
    const body = ((await res.json().catch(() => null)) ?? {
      ok: false,
      error: "unreadable-body",
    }) as SlackApiResult;
    if (!body.ok) throw new Error(`replies ${body.error ?? "unreadable-body"}`);
    return body.messages ?? [];
  }
}
