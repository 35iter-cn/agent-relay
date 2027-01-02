import { mentionedUserIds } from "./route.ts";
import type { SlackEvent } from "../types.ts";

export interface EventVerdict {
  ok: boolean;
  why?: string;
  thread?: string;
  channel?: string;
  relayed?: boolean;
}

const PASSING_SUBTYPES = ["thread_broadcast", "file_share"];

export function stripMentions(text: unknown): string {
  return String(text ?? "")
    .replace(/\s*<@[A-Z0-9]+>/g, "")
    .trim();
}

export function acceptsEvent(
  event: SlackEvent | null | undefined,
  {
    botUser = null,
    botId = null,
    botUsers = null,
    botIds = null,
  }: {
    botUser?: string | null;
    botId?: string | null;
    botUsers?: Set<string> | null;
    botIds?: Set<string> | null;
  } = {},
): EventVerdict {
  if (!event) return { ok: false, why: "empty" };
  if (event.subtype && !PASSING_SUBTYPES.includes(event.subtype))
    return { ok: false, why: "subtype" };

  const ours = botUsers ? new Set(botUsers) : new Set(botUser ? [botUser] : []);
  const ids = botIds ? new Set(botIds) : new Set<string>();
  const authorIsBot = Boolean(
    (event.user && ours.has(event.user)) || (event.bot_id && ids.has(event.bot_id)),
  );
  if (authorIsBot) {
    // A configured bot may hand a thread to another configured bot: it has to
    // name that bot and carry a real body. Self-mentions and bare bot chatter
    // stay ignored, and the hop limit lives in the adapter (it needs state).
    const self = new Set<string>(
      [botUser, botId].filter((value): value is string => Boolean(value)),
    );
    if (![...mentionedUserIds(event.text)].some((id) => self.has(id)))
      return { ok: false, why: "bot" };
    if (!stripMentions(event.text) && !event.files?.length) return { ok: false, why: "empty-text" };
    return { ok: true, thread: event.thread_ts ?? event.ts, channel: event.channel, relayed: true };
  }
  if (event.bot_id) return { ok: false, why: "bot" };
  if (!stripMentions(event.text) && !event.files?.length) return { ok: false, why: "empty-text" };
  return { ok: true, thread: event.thread_ts ?? event.ts, channel: event.channel };
}
