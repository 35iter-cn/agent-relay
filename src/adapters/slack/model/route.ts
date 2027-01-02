import { MAX_RELAY_HOPS } from "../../../shared/limits.ts";
import type { SlackBotCatalog, SlackBotIdentity, SlackEvent } from "../types.ts";

export interface MentionClassification {
  mentioned: string[];
  local: string[];
  foreign: string[];
  other: string[];
}

export interface RouteTarget {
  botId: string;
  thread: string | undefined;
}

export interface RelayHop {
  count?: number;
  ts?: string | number;
  noticed?: boolean;
}

/** Mentions in Slack mrkdwn: `<@U123>` / `<@B123>` or with `|label`. */
export function mentionedUserIds(text: unknown): Set<string> {
  const ids = new Set<string>();
  for (const match of String(text ?? "").matchAll(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g)) ids.add(match[1]);
  return ids;
}

/**
 * Classify every mention in one message against the local bot catalog and the cached
 * workspace bot directory. `local` are local bot ids, `foreign` are other bots (or
 * non-local mention when the directory is unknown), `other` are verified non-bot users.
 */
export function classifyMentions(
  event: SlackEvent | null | undefined,
  {
    bots,
    isBot = () => false,
    directoryKnown = true,
  }: { bots?: SlackBotCatalog; isBot?: (id: string) => boolean; directoryKnown?: boolean } = {},
): MentionClassification {
  const catalog = bots instanceof Map ? bots : new Map(Object.entries(bots ?? {}));
  const mentioned = [...mentionedUserIds(event?.text)];
  const local: string[] = [];
  const foreign: string[] = [];
  const other: string[] = [];
  for (const id of mentioned) {
    const hit = [...catalog.entries()].find(([, bot]) => bot?.botUser === id || bot?.botId === id);
    if (hit) {
      if (!local.includes(hit[0])) local.push(hit[0]);
      continue;
    }
    if (!directoryKnown) {
      foreign.push(id);
      continue;
    }
    if (isBot(id) || /^B[A-Z0-9]+$/.test(id)) foreign.push(id);
    else other.push(id);
  }
  return { mentioned, local, foreign, other };
}

/** True when the text @-mentions this bot's user id (`U…`) or Slack bot id (`B…`). */
export function mentionsBot(
  event: SlackEvent | null | undefined,
  bot: SlackBotIdentity | null | undefined,
): boolean {
  const ids = mentionedUserIds(event?.text);
  if (!ids.size) return false;
  if (bot?.botUser && ids.has(bot.botUser)) return true;
  if (bot?.botId && ids.has(bot.botId)) return true;
  return false;
}

/**
 * True when the message is a thread reply that belongs to this bot.
 * `threadOwner(thread, botId)` returns whether that bot is the exclusive
 * speaker for the thread (see `threadSpeak` in the slack adapter).
 */
export function repliesToBotMessage(
  event: SlackEvent | null | undefined,
  botId: string,
  { threadOwner }: { threadOwner?: (thread: string, botId: string) => boolean } = {},
): boolean {
  const thread = event?.thread_ts;
  if (!thread || thread === event.ts) return false;
  if (typeof threadOwner !== "function") return false;
  return Boolean(threadOwner(thread, botId));
}

/**
 * Bot-to-bot handoff budget for one thread. `held` is `{count, ts, noticed}`;
 * the same message is counted once even though every bot socket sees it. A
 * person's message clears the budget in the adapter. The number lives in
 * `src/infra/shared/limits.ts`.
 */

export function relayHopVerdict(
  held: RelayHop | null | undefined,
  { ts, max = MAX_RELAY_HOPS }: { ts?: string; max?: number } = {},
) {
  if (!ts) return { allowed: true, next: held ?? null, firstBlock: false };
  if (held?.ts === ts) return { allowed: true, next: held, firstBlock: false };
  const count = Number(held?.count ?? 0);
  if (count >= max) {
    // The block is reported once per episode: every later relayed message in
    // the same thread is refused, but only the first one tells the thread.
    const firstBlock = !held?.noticed;
    return { allowed: false, next: firstBlock ? { ...held, noticed: true } : held, firstBlock };
  }
  return { allowed: true, next: { count: count + 1, ts }, firstBlock: false };
}

/**
 * Decide which configured bots should wake for one inbound event.
 * `members` is the set of bot ids present in the channel (bots ∩ channel members).
 * When membership is unknown, pass every configured bot id (multi-bot / require @).
 * `relayed` means the author is a configured bot; the adapter has already checked
 * that it mentions another configured bot with a real body.
 *
 * Ownership, highest first:
 * - explicit @ of a configured bot → only the mentioned bots present here; a
 *   mention of a bot that is not in the channel wakes nobody (it is not our message)
 *   except the bot that posted a notice under this thread: notices may be posted
 *   through Slack's public-channel write scope without channel membership
 * - the thread's current speakers from `threadOwner` (bare reply / notice handoff)
 * - exactly one configured bot present → that bot
 * - otherwise → nobody
 *
 * A bot author may only use the first rule: it never inherits a speaker and never
 * gets the single-bot fallback, so two bots cannot keep a thread alive by chatting.
 */
export function routeInbound(
  event: SlackEvent | null | undefined,
  {
    bots,
    members,
    threadOwner,
    relayed = false,
    otherBotsPresent = false,
    rosterKnown = true,
    foreignMention = false,
    noticeOwner = null,
  }: {
    bots?: SlackBotCatalog;
    members?: Set<string>;
    threadOwner?: (thread: string, botId: string) => boolean;
    relayed?: boolean;
    otherBotsPresent?: boolean;
    rosterKnown?: boolean;
    foreignMention?: boolean;
    noticeOwner?: string | null;
  } = {},
): RouteTarget[] {
  if (!event) return [];

  const catalog = bots instanceof Map ? bots : new Map(Object.entries(bots ?? {}));
  const present: string[] = [...catalog.keys()].filter((id) => members?.has?.(id));
  if (noticeOwner && catalog.has(noticeOwner) && !present.includes(noticeOwner))
    present.push(noticeOwner);
  if (!present.length) return [];

  const thread = event.thread_ts ?? event.ts;
  const authorBot = relayed
    ? ([...catalog.entries()].find(
        ([, bot]) =>
          (event.user && bot?.botUser === event.user) ||
          (event.bot_id && bot?.botId === event.bot_id),
      )?.[0] ?? null)
    : null;

  if (relayed) {
    if (!authorBot) return [];
    const aimed = [...catalog.entries()]
      .filter(([id, bot]) => id !== authorBot && mentionsBot(event, bot))
      .map(([id]) => id);
    return aimed.filter((id) => present.includes(id)).map((botId) => ({ botId, thread }));
  }

  const aimed = [...catalog.entries()]
    .filter(([, bot]) => mentionsBot(event, bot))
    .map(([id]) => id);
  if (aimed.length)
    return aimed.filter((id) => present.includes(id)).map((botId) => ({ botId, thread }));

  if (foreignMention) return [];

  const owned = present.filter((id) => repliesToBotMessage(event, id, { threadOwner }));
  if (owned.length) return owned.map((botId) => ({ botId, thread }));

  if (rosterKnown && !otherBotsPresent && present.length === 1)
    return [{ botId: present[0], thread }];
  return [];
}

/**
 * Drop thread speakers whose root is older than the retention window. A notice
 * seed is one entry per delivered root; without this the map grows with every
 * notice for the life of the state file.
 */
export function pruneThreadSpeak(
  threadSpeak: Record<string, string[]> | undefined | null,
  now: number = Date.now(),
  retentionMs: number = 30 * 86_400_000,
): Record<string, string[]> {
  const kept: Record<string, string[]> = {};
  for (const [thread, ids] of Object.entries(threadSpeak ?? {})) {
    const seconds = Number(String(thread).split(".")[0]);
    if (Number.isFinite(seconds) && now - seconds * 1000 > retentionMs) continue;
    kept[thread] = ids;
  }
  return kept;
}
