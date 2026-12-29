import { mentionedUserIds } from "./route.ts";
import { replyText } from "../../domain/replies.ts";
import { MAX_RELAY_HOPS } from "../../application/shared/limits.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { log } from "../../application/shared/log.ts";
import type { BotConfig } from "../../application/contracts/config.ts";
import type { Repositories } from "../persistence/repositories.ts";
import type { SlackApiFn, SlackContext, SlackEvent } from "./types.ts";
import type { createBotDirectory } from "./membership.ts";
import type { createRuntime } from "./api.ts";

export interface PlatformHopsDeps {
  apiFor: (token: string) => SlackApiFn;
  botIds: string[];
  bots: Record<string, BotConfig>;
  botDirectory: ReturnType<typeof createBotDirectory>;
  runtimeFor: (ctx: SlackContext) => ReturnType<typeof createRuntime>;
  crossHostNotices: () => Record<string, number>;
  repos: Repositories | null;
  defaultChannel: string | null;
  seenEvents: Map<string, number>;
  DUP_EVENT_TTL_MS: number;
}

export function createPlatformHops(ctx: PlatformHopsDeps) {
  const {
    apiFor,
    botIds,
    bots,
    botDirectory,
    runtimeFor,
    crossHostNotices,
    repos,
    defaultChannel,
    seenEvents,
    DUP_EVENT_TTL_MS,
  } = ctx;

  async function notifyCrossHostHandoff(
    ctx: SlackContext,
    text: string,
    sent: { messageId?: string | null } | null | undefined,
  ): Promise<void> {
    const mentioned = [...mentionedUserIds(text)];
    if (!mentioned.length) return;
    await botDirectory.ensure();
    if (!botDirectory.known()) return;
    const foreign = mentioned.filter((id) => {
      if (botIds.some((botId) => bots[botId]?.botUser === id || bots[botId]?.botId === id))
        return false;
      return botDirectory.isBot(id) || /^B[A-Z0-9]+$/.test(id);
    });
    if (!foreign.length) return;
    const thread = ctx?.replyTo ?? ctx?.thread ?? sent?.messageId ?? ctx?.messageId ?? null;
    const channel = ctx?.channel ?? defaultChannel;
    if (!channel) return;
    const notices = crossHostNotices();
    const key = String(thread ?? channel);
    if (notices[key]) return;
    notices[key] = Date.now();
    if (repos) repos.meta.setCrossHost(notices);
    log("warn", "cross-host-handoff", String(thread ?? ""), foreign.join(","));
    try {
      await runtimeFor(ctx).reply(
        { ...ctx, channel, replyTo: thread },
        replyText("N5001", Date.now()),
      );
    } catch (error) {
      log("warn", "cross-host-handoff-notice", errorMessage(error));
    }
  }

  /** Tell the thread once that the bots stopped talking to each other. */
  async function postHopNotice(
    botId: string,
    channel: string,
    thread: string,
    ts: string,
  ): Promise<void> {
    const max = MAX_RELAY_HOPS;
    try {
      await runtimeFor({ botId }).reply(
        { channel, replyTo: thread, messageId: ts },
        `(auto-handoff has run ${max} times in a row; stopping here — one user message resumes it.)`,
      );
    } catch (error) {
      log("warn", "relay-hop-notice", errorMessage(error));
    }
  }

  /**
   * Slack can deliver the same Socket Mode event twice (a retry, or two
   * overlapping connections during a refresh). Drop the second copy before
   * routing so the hop budget and the journal see one message once. The key is
   * per bot: an event delivered to two bots is two legitimate deliveries.
   */
  function firstDelivery(event: SlackEvent | null | undefined, botId: string): boolean {
    const key = `${botId}:${event?.event_id ?? `${event?.channel ?? ""}:${event?.ts ?? ""}:${event?.subtype ?? "message"}`}`;
    const at = Date.now();
    const held = seenEvents.get(key);
    if (held !== undefined && at - held < DUP_EVENT_TTL_MS) return false;
    seenEvents.set(key, at);
    if (seenEvents.size > 1_000) {
      for (const [id, stamp] of seenEvents)
        if (at - stamp >= DUP_EVENT_TTL_MS) seenEvents.delete(id);
    }
    return true;
  }

  async function resolveSlackBotIds(): Promise<void> {
    for (const id of botIds) {
      const bot = bots[id];
      if (!bot?.botToken || (bot.botId && bot.workspace)) continue;
      try {
        const body = await apiFor(bot.botToken)("auth.test", {});
        if (body?.ok && body.bot_id) {
          bot.botId = String(body.bot_id);
          // The same call answers "which workspace am I in": the prompt names it so a
          // round never mistakes another workspace's channels for its own.
          bot.workspace = String(body.team ?? "");
          bot.teamId = String(body.team_id ?? "");
          bot.workspaceUrl = String(body.url ?? "");
          log("info", "bot-id", id, bot.botId);
        } else {
          log("warn", "bot-id", id, body?.error ?? "no-bot_id");
        }
      } catch (error) {
        log("warn", "bot-id", id, errorMessage(error));
      }
    }
  }

  return { notifyCrossHostHandoff, postHopNotice, firstDelivery, resolveSlackBotIds };
}
