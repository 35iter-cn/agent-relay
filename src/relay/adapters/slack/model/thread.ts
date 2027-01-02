import { parseSlackTs } from "../../../../shared/time.ts";

/** Slack messages stay raw Markdown: the model reads them, nothing renders them. */

export interface ThreadMessage {
  id: string;
  ts: string;
  author: string;
  isBot: boolean;
  content: string;
  files: number;
  self?: boolean;
}

export type RawMessage = Record<string, unknown>;

const byId = (a: ThreadMessage, b: ThreadMessage): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function normalizeMessage(message: unknown): ThreadMessage {
  const source = (message ?? null) as RawMessage | null;
  const id = String(source?.id ?? source?.ts ?? "").trim();
  const content = String(source?.content ?? source?.text ?? "").trim();
  const files = Array.isArray(source?.files)
    ? source.files.length
    : Number(source?.files ?? 0) || 0;
  return {
    id,
    ts: id,
    author: String(
      source?.author ?? source?.user ?? source?.bot_id ?? source?.username ?? "unknown",
    ),
    isBot: Boolean(source?.isBot ?? source?.bot_id),
    content,
    files,
  };
}

/** Union by message id. Later copies only fill gaps, so re-reads never blank a cached body. */
export function mergeMessages(...groups: unknown[][]): ThreadMessage[] {
  const seen = new Map<string, ThreadMessage>();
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
export function newestTs(messages: ThreadMessage[] | null | undefined): string | null {
  let newest: string | null = null;
  for (const message of messages ?? [])
    if (message?.id && (!newest || message.id > newest)) newest = message.id;
  return newest;
}

const READ_PAGE_SIZE = 3;

/**
 * One page of the thread: the newest messages strictly below `through`, never more
 * than three, oldest first. Timestamps compare as integer microseconds; the bound
 * itself is not part of its own page — an agent reading its own round already holds
 * that message in its prompt. The bot's own messages are kept and marked `self`;
 * `author` already says who spoke. `latest` echoes the bound this read used, or the
 * newest message returned when no bound was given. Reading further back means
 * calling again with `through` set to the oldest ts just returned: every page starts
 * strictly below the previous one, so pages never repeat a message.
 */
export function selectWindow(
  messages: ThreadMessage[],
  { botUser = null, through = null }: { botUser?: string | null; through?: string | null } = {},
) {
  const cap = parseSlackTs(through);
  const ranked: Array<{ message: ThreadMessage; ts: number }> = [];
  for (const message of messages ?? []) {
    const ts = parseSlackTs(message.ts);
    if (ts == null) continue;
    if (cap != null && ts >= cap) continue;
    ranked.push({ message, ts });
  }
  ranked.sort((a, b) => b.ts - a.ts);
  const tagged = ranked
    .slice(0, READ_PAGE_SIZE)
    .reverse()
    .map(({ message }) => ({
      ...message,
      self: Boolean(botUser && message.author === botUser),
    }));
  const bound = String(through ?? "").trim() || null;
  return { messages: tagged, latest: bound ?? tagged.at(-1)?.ts ?? null };
}

export const THREAD_READ_HINT =
  "thread read could not read this thread (it may not exist yet, the ts may not be the root message, or the bot may not be in the channel); handle the message at hand as usual, do not retry.";

export function unreadableThread({
  channel,
  thread,
  bot,
  error,
}: {
  channel?: string | null;
  thread?: string | null;
  bot?: string | null;
  error?: unknown;
}) {
  return {
    ok: false,
    channel: channel ?? null,
    thread: thread ?? null,
    bot: bot ?? null,
    error: String(error ?? "unreadable"),
    hint: THREAD_READ_HINT,
  };
}
