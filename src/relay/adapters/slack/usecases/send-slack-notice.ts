import { groupChannel } from "../../../../infra/config/types.ts";
import { log } from "../../../../shared/log.ts";
import type { NoticeResult } from "../../../../shared/messaging.ts";
import type { SlackStateStore } from "../../persistence/sqlite/slack-state-store.ts";
import type { SlackWorkspace } from "../workspace.ts";
import type { ComposeSlackReply } from "./compose-slack-reply.ts";

const ROUTE_FALLBACK_ERRORS = new Set(["channel_not_found", "not_in_channel", "is_archived"]);

export class SendSlackNotice {
  constructor(
    private readonly slackWorkspace: SlackWorkspace,
    private readonly slackStateStore: SlackStateStore,
    private readonly composeSlackReply: ComposeSlackReply,
  ) {}

  async execute(
    text: string,
    {
      channel = null,
      group = "",
      botId = null,
      thread = null,
    }: {
      channel?: string | null;
      group?: string;
      botId?: string | null;
      thread?: string | null;
    } = {},
  ): Promise<NoticeResult> {
    const bots = this.slackWorkspace;
    const bot = bots.botOf(botId ?? bots.primaryId);
    if (!bot?.botToken) throw new Error("postNotice: bots[].botToken missing");
    const explicit = String(channel ?? "").trim();
    const target = explicit ? null : groupChannel(bots.relayConfig, group);
    if (target?.refused) throw new Error(`postNotice ${target.refused}`);
    if (target?.unmapped) log("warn", "notice-group", `${target.unmapped} → ${target.group}`);
    const api = bots.apiForBot(botId ?? bots.primaryId);
    if (!api) throw new Error("postNotice: bots[].botToken missing");
    const owner = botId ? String(botId).trim() : null;
    const replyTo = String(thread ?? "").trim() || null;
    const parts = this.composeSlackReply.parts(text);
    const send = async (targetChannel: string): Promise<NoticeResult> => {
      let last: string | null = null;
      for (const part of parts) {
        const res = await api("chat.postMessage", {
          channel: targetChannel,
          text: part.text,
          blocks: part.blocks,
          ...(replyTo ? { thread_ts: replyTo } : {}),
        });
        if (!res.ok) {
          const error = Object.assign(new Error(`postNotice ${res.error}`), {
            slackError: res.error,
          });
          throw error;
        }
        if (owner && res.ts && !replyTo)
          this.slackStateStore.setThreadSpeakers(String(res.ts), [bots.speakerIdForBot(owner)]);
        last = res.ts ?? last;
      }
      return { messageId: last, channel: targetChannel };
    };
    if (explicit) return send(explicit);
    try {
      return await send(target!.channel as string);
    } catch (error) {
      if (
        !ROUTE_FALLBACK_ERRORS.has((error as { slackError?: string })?.slackError ?? "") ||
        !bots.defaultChannel ||
        target!.channel === bots.defaultChannel
      )
        throw error;
      log(
        "warn",
        "notice-group-fallback",
        String((error as { slackError?: string })?.slackError),
        `${target!.channel} → ${bots.defaultChannel}`,
      );
      return send(bots.defaultChannel);
    }
  }
}
