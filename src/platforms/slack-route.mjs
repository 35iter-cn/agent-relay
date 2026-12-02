/** Mentions in Slack mrkdwn: `<@U123>` or `<@U123|label>`. */
export function mentionedUserIds(text) {
  const ids = new Set();
  for (const match of String(text ?? "").matchAll(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g)) ids.add(match[1]);
  return ids;
}

export function mentionsBot(event, bot) {
  const user = bot?.botUser;
  if (!user) return false;
  return mentionedUserIds(event?.text).has(user);
}

export function acceptsAuthor(event, allowedUser) {
  if (!event || !allowedUser) return false;
  if (event.user !== allowedUser) return false;
  return true;
}

/**
 * True when the message is a thread reply that belongs to this bot.
 * `threadOwner(threadTs, botId)` returns whether that bot already owns the thread
 * (session/convs entry, or parent message authored by the bot).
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
 */
export function routeInbound(event, { bots, members, allowedUser, threadOwner } = {}) {
  if (!event || !allowedUser) return [];
  if (!acceptsAuthor(event, allowedUser)) return [];

  const catalog = bots instanceof Map ? bots : new Map(Object.entries(bots ?? {}));
  const present = [...catalog.keys()].filter((id) => members?.has?.(id));
  if (!present.length) return [];

  if (present.length === 1) {
    return [{ botId: present[0], thread: event.thread_ts ?? event.ts }];
  }

  const hit = new Set();
  for (const id of present) {
    const bot = catalog.get(id);
    if (mentionsBot(event, bot) || repliesToBotMessage(event, id, { threadOwner })) hit.add(id);
  }
  return [...hit].map((botId) => ({ botId, thread: event.thread_ts ?? event.ts }));
}
