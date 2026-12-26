import { chunkText } from "../../domain/shared/chunk.ts";
import { groupChannel } from "../../application/contracts/config.ts";
import { CHUNK_LIMIT, sendMarkdown } from "./api.ts";
import type { BotConfig, Log, RelayConfig } from "../../application/contracts/config.ts";
import type { Repositories } from "../persistence/repositories.ts";
import type { SlackApiFn } from "./types.ts";

const ALERT_COOLDOWN_MS = 30 * 60_000;
const ROUTE_FALLBACK_ERRORS = new Set(["channel_not_found", "not_in_channel", "is_archived"]);

export function alertAllowed(
  alerts: Record<string, string> | undefined | null,
  kind: string,
  now: number,
  cooldownMs: number = ALERT_COOLDOWN_MS,
): boolean {
  const last = Date.parse(alerts?.[kind] ?? "");
  return !Number.isFinite(last) || now - last > cooldownMs;
}

export function createAlerter({
  repos,
  log,
}: {
  repos: Repositories | null;
  log: Log;
}): (kind: string, text: string) => void {
  function alertOnce(kind: string, text: string): void {
    const now = Date.now();
    if (!repos) return;
    const alerts = { [kind]: repos.meta.alert(kind) ?? "" };
    if (!alertAllowed(alerts, kind, now)) return log("info", "alert-suppressed", kind);
    repos.meta.setAlert(kind, new Date(now).toISOString());
    log("warn", "alert", kind, text);
  }

  return alertOnce;
}

export interface NoticeSenderDeps {
  config: RelayConfig;
  log: Log;
  botOf: (botId: string | null | undefined) => BotConfig | null | undefined;
  primaryId: string | null;
  defaultChannel: string | null;
  apiFor: (token: string) => SlackApiFn;
  setThreadSpeakers: (thread: string, ids: string[]) => void;
}

export function createNoticeSender({
  config,
  log,
  botOf,
  primaryId,
  defaultChannel,
  apiFor,
  setThreadSpeakers,
}: NoticeSenderDeps) {
  return async function postNotice(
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
  ) {
    const bot = botOf(botId ?? primaryId);
    if (!bot?.botToken) throw new Error("postNotice: bots[].botToken missing");
    const explicit = String(channel ?? "").trim();
    const target = explicit ? null : groupChannel(config, group);
    if (target?.refused) throw new Error(`postNotice ${target.refused}`);
    if (target?.unmapped) log("warn", "notice-group", `${target.unmapped} → ${target.group}`);
    const api = apiFor(bot.botToken);
    const owner = botId ? String(botId).trim() : null;
    const replyTo = String(thread ?? "").trim() || null;
    const send = async (
      channel: string,
    ): Promise<{ messageId: string | null; channel: string }> => {
      let last: string | null = null;
      for (const part of chunkText(text, CHUNK_LIMIT)) {
        const res = await sendMarkdown(
          api,
          "chat.postMessage",
          { channel, text: part, ...(replyTo ? { thread_ts: replyTo } : {}) },
          log,
        );
        if (!res.ok) {
          const error = Object.assign(new Error(`postNotice ${res.error}`), {
            slackError: res.error,
          });
          throw error;
        }
        // A notice posted as a channel root belongs to the bot that posted it:
        // a bare reply in its thread is a reply to that bot, not a broadcast.
        // A notice inside an existing thread is an ordinary message and does
        // not take the thread over.
        if (owner && res.ts && !replyTo) setThreadSpeakers(String(res.ts), [owner]);
        last = res.ts ?? last;
      }
      return { messageId: last, channel };
    };
    // An explicit channel is the sender's answer: never reroute it to a group.
    if (explicit) return send(explicit);
    try {
      return await send(target!.channel as string);
    } catch (error) {
      if (
        !ROUTE_FALLBACK_ERRORS.has((error as { slackError?: string })?.slackError ?? "") ||
        !defaultChannel ||
        target!.channel === defaultChannel
      )
        throw error;
      log(
        "warn",
        "notice-group-fallback",
        String((error as { slackError?: string })?.slackError),
        `${target!.channel} → ${defaultChannel}`,
      );
      return send(defaultChannel);
    }
  };
}
