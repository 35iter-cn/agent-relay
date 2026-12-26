import type { RawMessage, ThreadMessage } from "../../domain/threads/model.ts";
import { normalizeMessage } from "../../domain/threads/model.ts";

const MAX_PAGES = 20;

interface SlackResponse {
  ok?: boolean;
  error?: string;
  messages?: RawMessage[];
  members?: string[];
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
}

export type FetchLike = (url: string, init: RequestInit) => Promise<{ json(): Promise<unknown> }>;

/**
 * Read a Slack thread with a bot token.
 * `conversations.replies` only accepts form-encoded bodies; a JSON body answers
 * `invalid_arguments` (reproduced 2026-12-02), which silently broke every read
 * that went through the old JSON path.
 */
export async function fetchThreadReplies({
  channel,
  thread,
  botToken,
  oldest = null,
  limit = 200,
  fetchFn = fetch,
  maxPages = MAX_PAGES,
}: {
  channel?: string;
  thread?: string;
  botToken?: string;
  oldest?: string | number | null;
  limit?: number;
  fetchFn?: FetchLike;
  maxPages?: number;
} = {}) {
  if (!botToken) throw new Error("no-bot-token");
  if (!channel) throw new Error("no-channel");
  if (!thread) throw new Error("no-thread");
  const seen = new Map<string, ThreadMessage>();
  let cursor = "";
  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({
      channel: String(channel),
      ts: String(thread),
      limit: String(limit),
    });
    if (oldest) {
      params.set("oldest", String(oldest));
      params.set("inclusive", "false");
    }
    if (cursor) params.set("cursor", cursor);
    const res = await fetchFn("https://slack.com/api/conversations.replies", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: params.toString(),
    });
    const body = (await res.json().catch(() => null)) as SlackResponse | null;
    if (!body?.ok) throw new Error(`replies ${body?.error ?? "unreadable-body"}`);
    for (const message of body.messages ?? []) {
      const normalized = normalizeMessage(message);
      if (normalized.id) seen.set(normalized.id, normalized);
    }
    const next = body.response_metadata?.next_cursor ?? "";
    if (!body.has_more || !next) break;
    cursor = next;
  }
  return [...seen.values()];
}

/** Channel members for a thread's channel; first page plus `more` for the rest. */
export async function fetchConversationMembers({
  channel,
  botToken,
  limit = 200,
  fetchFn = fetch,
}: { channel?: string; botToken?: string; limit?: number; fetchFn?: FetchLike } = {}) {
  if (!botToken) throw new Error("no-bot-token");
  if (!channel) throw new Error("no-channel");
  const params = new URLSearchParams({ channel: String(channel), limit: String(limit) });
  const res = await fetchFn("https://slack.com/api/conversations.members", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${botToken}`,
      "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
    },
    body: params.toString(),
  });
  const body = (await res.json().catch(() => null)) as SlackResponse | null;
  if (!body?.ok) throw new Error(`members ${body?.error ?? "unreadable-body"}`);
  return { members: body.members ?? [], more: Boolean(body.response_metadata?.next_cursor) };
}
