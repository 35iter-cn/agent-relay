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
 * Decide which configured bots should wake for one inbound event.
 * `members` is the set of bot ids present in the channel (bots ∩ channel members).
 * When membership is unknown, pass every configured bot id (multi-bot / require @).
 *
 * Multi-bot rules:
 * - any @ of present bots → only those mentioned bots (prior speaker shuts up)
 * - bare thread reply → only the exclusive speaker(s) from `threadOwner`
 * - dual @ still fans out to every mentioned bot
 */
export function routeInbound(event, { bots, members, allowedUser, threadOwner } = {}) {
  if (!event || !allowedUser) return [];
  if (!acceptsAuthor(event, allowedUser)) return [];

  const catalog = bots instanceof Map ? bots : new Map(Object.entries(bots ?? {}));
  const present = [...catalog.keys()].filter((id) => members?.has?.(id));
  if (!present.length) return [];

  const thread = event.thread_ts ?? event.ts;

  if (present.length === 1) {
    return [{ botId: present[0], thread }];
  }

  const mentioned = present.filter((id) => mentionsBot(event, catalog.get(id)));
  if (mentioned.length) {
    return mentioned.map((botId) => ({ botId, thread }));
  }

  const owned = present.filter((id) => repliesToBotMessage(event, id, { threadOwner }));
  return owned.map((botId) => ({ botId, thread }));
}
