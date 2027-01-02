import { deliveryError } from "../../../domain/delivery/errors.ts";
import { replyText } from "../../../domain/notices/replies.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { log } from "../../../../shared/log.ts";
import type { ReplyResult, ReplyTarget } from "../../../../shared/messaging.ts";
import { isPermanentSlackError } from "../model/failures.ts";
import { mentionedUserIds } from "../model/route.ts";
import { slackPartIssues, type SlackRenderedMessagePart } from "../model/markdown.ts";
import type { SlackContext } from "../types.ts";
import type { createBotDirectory } from "../membership.ts";
import type { SlackStateStore } from "../../persistence/sqlite/slack-state-store.ts";
import type { SlackWorkspace } from "../workspace.ts";
import type { ComposeSlackReply } from "./compose-slack-reply.ts";

export class DeliverSlackReply {
  constructor(
    private readonly slackWorkspace: SlackWorkspace,
    private readonly slackStateStore: SlackStateStore,
    private readonly slackBotDirectory: ReturnType<typeof createBotDirectory>,
    private readonly composeSlackReply: ComposeSlackReply,
  ) {}

  private targetChannel(ctx: SlackContext): string | null {
    return ctx?.channel ?? this.slackWorkspace.defaultChannel;
  }

  async sendPart(ctx: SlackContext, part: SlackRenderedMessagePart): Promise<ReplyResult> {
    const issues = slackPartIssues(part);
    if (issues.length)
      throw deliveryError(`invalid Slack blocks: ${issues.join("; ")}`, {
        retryable: false,
        code: "invalid-blocks",
      });
    const api = this.slackWorkspace.apiForBot(ctx?.botId);
    if (!api) throw deliveryError("no SLACK_BOT_TOKEN", { retryable: false, code: "no-token" });
    const channel = this.targetChannel(ctx);
    try {
      const res = await api("chat.postMessage", {
        channel,
        text: part.text,
        blocks: part.blocks,
        ...(ctx?.replyTo ? { thread_ts: ctx.replyTo } : {}),
      });
      if (!res.ok)
        throw deliveryError(`postMessage ${res.error ?? "failed"}`, {
          retryable: !isPermanentSlackError(res.error),
          code: res.error ?? null,
        });
      if (!res.ts) throw deliveryError("postMessage returned no ts", { code: "no-ts" });
      return { messageId: res.ts, channel: res.channel ?? channel };
    } catch (error) {
      log("warn", "postMessage", errorMessage(error));
      throw error;
    }
  }

  async execute(ctx: ReplyTarget, part: SlackRenderedMessagePart): Promise<ReplyResult> {
    const sent = await this.sendPart(ctx as SlackContext, part);
    await this.notifyCrossHostHandoff(ctx as SlackContext, part.text, sent);
    return sent;
  }

  async sendText(ctx: ReplyTarget, text: string): Promise<ReplyResult> {
    const parts = this.composeSlackReply.parts(text);
    if (!parts.length) {
      return { messageId: null, channel: this.targetChannel(ctx as SlackContext) };
    }
    let sent: ReplyResult = {
      messageId: null,
      channel: this.targetChannel(ctx as SlackContext),
    };
    for (const part of parts) {
      sent = await this.sendPart(ctx as SlackContext, part);
    }
    await this.notifyCrossHostHandoff(ctx as SlackContext, text, sent);
    return sent;
  }

  private async notifyCrossHostHandoff(
    ctx: SlackContext,
    text: string,
    sent: ReplyResult,
  ): Promise<void> {
    const mentioned = [...mentionedUserIds(text)];
    if (!mentioned.length) return;
    await this.slackBotDirectory.ensure();
    if (!this.slackBotDirectory.known()) return;
    const foreign = mentioned.filter((id) => {
      if (
        this.slackWorkspace.botIds.some((botId) => {
          const bot = this.slackWorkspace.bots[botId];
          return bot?.botUser === id || bot?.botId === id;
        })
      )
        return false;
      return this.slackBotDirectory.isBot(id) || /^B[A-Z0-9]+$/.test(id);
    });
    if (!foreign.length) return;
    const thread = ctx?.replyTo ?? ctx?.thread ?? sent?.messageId ?? ctx?.messageId ?? null;
    const channel = ctx?.channel ?? this.slackWorkspace.defaultChannel;
    if (!channel) return;
    const notices = this.slackStateStore.crossHostNotices();
    const key = String(thread ?? channel);
    if (notices[key]) return;
    notices[key] = Date.now();
    this.slackStateStore.setCrossHost(notices);
    log("warn", "cross-host-handoff", String(thread ?? ""), foreign.join(","));
    try {
      await this.sendText({ ...ctx, channel, replyTo: thread }, replyText("N5001", Date.now()));
    } catch (error) {
      log("warn", "cross-host-handoff-notice", errorMessage(error));
    }
  }
}
