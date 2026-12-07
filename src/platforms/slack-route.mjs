import { MAX_RELAY_HOPS } from "../shared/limits.mjs";

/** Mentions in Slack mrkdwn: `<@U123>` / `<@B123>` or with `|label`. */
export function mentionedUserIds(text) {
  const ids = new Set();
  for (const match of String(text ?? "").matchAll(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g)) ids.add(match[1]);
  return ids;
}

/** True when the text @-mentions this bot's user id (`U…`) or Slack bot id (`B…`). */
export function mentionsBot(event, bot) {
  const ids = mentionedUserIds(event?.text);
  if (!ids.size) return false;
  if (bot?.botUser && ids.has(bot.botUser)) return true;
  if (bot?.botId && ids.has(bot.botId)) return true;
  return false;
}

export function acceptsAuthor(event, allowedUser) {
  if (!event || !allowedUser) return false;
  if (event.user !== allowedUser) return false;
  return true;
}

/**
 * True when the message is a thread reply that belongs to this bot.
 * `threadOwner(threadTs, botId)` returns whether that bot is the exclusive
 * speaker for the thread (see `threadSpeak` in the slack adapter).
 */
export function repliesToBotMessage(event, botId, { threadOwner } = {}) {
  const thread = event?.thread_ts;
  if (!thread || thread === event.ts) return false;
  if (typeof threadOwner !== "function") return false;
  return Boolean(threadOwner(thread, botId));
}

/**
 * Bot-to-bot handoff budget for one thread. `held` is `{count, ts, noticed}`;
 * the same message is counted once even though every bot socket sees it. A
 * person's message clears the budget in the adapter. The number lives in
 * `src/shared/limits.mjs`.
 */
export { MAX_RELAY_HOPS };

export function relayHopVerdict(held, { ts, max = MAX_RELAY_HOPS } = {}) {
  if (!ts) return { allowed: true, next: held ?? null, firstBlock: false };
  if (held?.ts === ts) return { allowed: true, next: held, firstBlock: false };
  const count = Number(held?.count ?? 0);
  if (count >= max) {
    // The block is reported once per episode: every later relayed message in
    // the same thread is refused, but only the first one tells the thread.
    const firstBlock = !held.noticed;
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
 * - the thread's current speakers from `threadOwner` (bare reply / notice handoff)
 * - exactly one configured bot present → that bot
 * - otherwise → nobody
 *
 * A bot author may only use the first rule: it never inherits a speaker and never
 * gets the single-bot fallback, so two bots cannot keep a thread alive by chatting.
 */
export function routeInbound(event, { bots, members, allowedUser, threadOwner, relayed = false } = {}) {
  if (!event) return [];

  const catalog = bots instanceof Map ? bots : new Map(Object.entries(bots ?? {}));
  const present = [...catalog.keys()].filter((id) => members?.has?.(id));
  if (!present.length) return [];

  const thread = event.thread_ts ?? event.ts;
  const authorBot = relayed
    ? ([...catalog.entries()].find(([, bot]) => (event.user && bot?.botUser === event.user) || (event.bot_id && bot?.botId === event.bot_id))?.[0] ?? null)
    : null;

  if (relayed) {
    if (!authorBot) return [];
    const aimed = [...catalog.entries()]
      .filter(([id, bot]) => id !== authorBot && mentionsBot(event, bot))
      .map(([id]) => id);
    return aimed.filter((id) => present.includes(id)).map((botId) => ({ botId, thread }));
  }

  if (!acceptsAuthor(event, allowedUser)) return [];

  const aimed = [...catalog.entries()]
    .filter(([, bot]) => mentionsBot(event, bot))
    .map(([id]) => id);
  if (aimed.length) return aimed.filter((id) => present.includes(id)).map((botId) => ({ botId, thread }));

  const owned = present.filter((id) => repliesToBotMessage(event, id, { threadOwner }));
  if (owned.length) return owned.map((botId) => ({ botId, thread }));

  if (present.length === 1) return [{ botId: present[0], thread }];
  return [];
}

/**
 * Drop thread speakers whose root is older than the retention window. A notice
 * seed is one entry per delivered root; without this the map grows with every
 * notice for the life of the state file.
 */
export function pruneThreadSpeak(threadSpeak, now = Date.now(), retentionMs = 30 * 86_400_000) {
  const kept = {};
  for (const [thread, ids] of Object.entries(threadSpeak ?? {})) {
    const seconds = Number(String(thread).split(".")[0]);
    if (Number.isFinite(seconds) && now - seconds * 1000 > retentionMs) continue;
    kept[thread] = ids;
  }
  return kept;
}
