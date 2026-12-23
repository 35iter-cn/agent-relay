const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Slack messages stay raw Markdown: the model reads them, nothing renders them. */
export function normalizeMessage(message) {
  const id = String(message?.id ?? message?.ts ?? "").trim();
  const content = String(message?.content ?? message?.text ?? "").trim();
  const files = Array.isArray(message?.files) ? message.files.length : Number(message?.files ?? 0) || 0;
  return {
    id,
    ts: id,
    author: String(message?.author ?? message?.user ?? message?.bot_id ?? message?.username ?? "unknown"),
    isBot: Boolean(message?.isBot ?? message?.bot_id),
    content,
    files,
  };
}

/** Union by message id. Later copies only fill gaps, so re-reads never blank a cached body. */
export function mergeMessages(...groups) {
  const seen = new Map();
  for (const group of groups) {
    for (const raw of group ?? []) {
      const message = normalizeMessage(raw);
      if (!message.id) continue;
      const previous = seen.get(message.id);
      seen.set(
        message.id,
        previous
          ? {
              ...previous,
              ...message,
              content: message.content || previous.content,
              files: message.files || previous.files,
            }
          : message,
      );
    }
  }
  return [...seen.values()].sort(byId);
}

/** Newest ts in the store; also the `oldest` marker for the next Slack fetch. */
export function newestTs(messages) {
  let newest = null;
  for (const message of messages ?? []) if (message?.id && (!newest || message.id > newest)) newest = message.id;
  return newest;
}

/**
 * Window the bot has not read yet: strictly newer than its cursor. The bot's own
 * messages are kept and marked `self`; `author` already says who spoke, and a
 * delivery check needs to see the bot's own line. `through` caps the window at the
 * message that woke this turn (inclusive); a wake round never sees what the person
 * sent after it. If the cursor has already moved past `through` (another session read
 * the same thread first), the trigger itself is still returned so the agent knows
 * which message it is answering. The cursor is advanced by the caller after a
 * successful read.
 */
export function selectWindow(messages, { cursor = null, botUser = null, through = null } = {}) {
  const after = String(cursor ?? "").trim();
  const bound = String(through ?? "").trim() || null;
  const fresh = (messages ?? []).filter(
    (message) => (after ? message.id > after : true) && (bound ? message.id <= bound : true),
  );
  let visible = fresh;
  if (bound && !visible.length) {
    const trigger = (messages ?? []).find((message) => message.id === bound);
    if (trigger) visible = [trigger];
  }
  const tagged = visible.map((message) => ({ ...message, self: Boolean(botUser && message.author === botUser) }));
  return { messages: tagged, latest: bound ?? tagged.at(-1)?.id ?? null };
}

/** Advance per-bot cursors to the newest message seen in this read (own replies included). */
export function advanceCursors(cursors, { botIds = [], through = null } = {}) {
  const next = { ...(cursors ?? {}) };
  if (!through) return next;
  for (const botId of botIds) {
    if (!botId) continue;
    const previous = String(next[botId] ?? "");
    if (!previous || through > previous) next[botId] = through;
  }
  return next;
}

export const THREAD_READ_HINT = "thread read could not read this thread (it may not exist yet, the ts may not be the root message, or the bot may not be in the channel); handle the message at hand as usual, do not retry.";

export function unreadableThread({ channel, thread, bot, error }) {
  return {
    ok: false,
    channel: channel ?? null,
    thread: thread ?? null,
    bot: bot ?? null,
    error: String(error ?? "unreadable"),
    hint: THREAD_READ_HINT,
  };
}
