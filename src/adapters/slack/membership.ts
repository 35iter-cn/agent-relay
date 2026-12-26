import { errorMessage } from "../../domain/shared/errors.ts";
import type { BotConfig, Log } from "../../application/contracts/config.ts";
import type { SlackApiFn, SlackEvent } from "./types.ts";
const MEMBERSHIP_TYPES = new Set([
  "member_joined_channel",
  "member_left_channel",
  "group_join",
  "group_leave",
]);

export function isMembershipEvent(event: SlackEvent | null | undefined): boolean {
  return Boolean(event && MEMBERSHIP_TYPES.has(event.type ?? ""));
}

export const MEMBER_TTL_MS = 10 * 60_000;
export const BOT_DIRECTORY_TTL_MS = 10 * 60_000;

interface SlackUser {
  deleted?: unknown;
  is_bot?: unknown;
  is_app_user?: unknown;
  id?: unknown;
  name?: unknown;
  real_name?: unknown;
  profile?: { display_name?: unknown; real_name?: unknown };
}

function isBotUser(user: unknown): boolean {
  const value = user as SlackUser | null | undefined;
  return Boolean(
    value && value.deleted !== true && (value.is_bot === true || value.is_app_user === true),
  );
}

function botName(user: unknown): string {
  const value = user as SlackUser | null | undefined;
  return String(
    value?.profile?.display_name || value?.profile?.real_name || value?.name || value?.id || "",
  );
}

/**
 * Workspace-wide bot users, cached. Multi-host routing needs to know that another bot
 * (possibly relay or not) is in a channel before applying the single-bot fallback.
 */
type BotDirectoryEntry = {
  bots: Map<string, { id: string; name: string }>;
  status: "ok" | "unknown";
  at: number;
};
export function createBotDirectory({
  listUsers,
  log = () => {},
  ttlMs = BOT_DIRECTORY_TTL_MS,
  now = () => Date.now(),
}: {
  listUsers: () => Promise<unknown[]>;
  log?: Log;
  ttlMs?: number;
  now?: () => number;
}) {
  let entry: BotDirectoryEntry | null = null;

  async function refresh() {
    try {
      const users = await listUsers();
      const bots = new Map<string, { id: string; name: string }>();
      for (const user of users ?? []) {
        const record = user as SlackUser | null | undefined;
        if (!isBotUser(user) || !record?.id) continue;
        bots.set(String(record.id), { id: String(record.id), name: botName(user) });
      }
      entry = { bots, status: "ok", at: now() };
      return entry;
    } catch (error) {
      log("warn", "users-failed", errorMessage(error));
      entry = { bots: entry?.bots ?? new Map(), status: "unknown", at: now() };
      return entry;
    }
  }

  async function ensure() {
    if (!entry || now() - entry.at >= ttlMs) return refresh();
    return entry;
  }

  return {
    ensure,
    refresh,
    known: () => entry?.status === "ok",
    isBot: (userId: unknown): boolean =>
      entry?.status === "ok" && entry.bots.has(String(userId ?? "")),
    nameOf: (userId: unknown): string =>
      entry?.bots.get(String(userId ?? ""))?.name ?? String(userId ?? ""),
  };
}

export async function listWorkspaceUsers(api: SlackApiFn): Promise<unknown[]> {
  const users: unknown[] = [];
  let cursor: string | undefined;
  do {
    const params: Record<string, unknown> = { limit: 200 };
    if (cursor) params.cursor = cursor;
    const res = await api("users.list", params);
    if (!res?.ok) throw new Error(`users.list ${res?.error ?? "unknown"}`);
    for (const user of res.members ?? []) users.push(user);
    cursor = res.response_metadata?.next_cursor || "";
  } while (cursor);
  return users;
}

/**
 * Channel → present bot ids (local configured bots ∩ channel members), plus other bot
 * members discovered through the workspace bot directory. API failure marks the channel
 * `unknown` and treats every local configured bot as present; routing treats that as
 * unverified so bare fallback does not fire.
 */
type MemberEntry = {
  botIds: Set<string>;
  otherBotIds: Set<string>;
  status: "ok" | "unknown";
  at: number;
};
export function createMemberCache({
  bots,
  listMembers,
  directory = null,
  log = () => {},
  ttlMs = MEMBER_TTL_MS,
  now = () => Date.now(),
}: {
  bots?: Record<string, BotConfig>;
  listMembers: (channel: string) => Promise<Iterable<string>>;
  directory?: { isBot?: (userId: string) => boolean } | null;
  log?: Log;
  ttlMs?: number;
  now?: () => number;
}) {
  const botIds = Object.keys(bots ?? {});
  const userToBot = new Map<string, string>();
  for (const [id, bot] of Object.entries(bots ?? {})) {
    if (bot?.botUser) userToBot.set(bot.botUser, id);
  }
  /** @type {Map<string, { botIds: Set<string>, otherBotIds: Set<string>, status: "ok" | "unknown", at: number }>} */
  const byChannel = new Map<string, MemberEntry>();

  function allBots() {
    return new Set(botIds);
  }

  function classify(memberUsers: Iterable<string>): { local: Set<string>; other: Set<string> } {
    const local = new Set<string>();
    const other = new Set<string>();
    for (const user of memberUsers) {
      const id = userToBot.get(user);
      if (id) local.add(id);
      else if (directory?.isBot?.(user)) other.add(user);
    }
    return { local, other };
  }

  function write(
    channel: string,
    memberUsers: Iterable<string>,
    status: "ok" | "unknown" = "ok",
  ): Set<string> {
    const { local, other } = classify(memberUsers);
    byChannel.set(channel, { botIds: local, otherBotIds: other, status, at: now() });
    return local;
  }

  function rosterOf(
    entry: MemberEntry | undefined,
  ): { local: Set<string>; other: Set<string>; status: "ok" | "unknown" } | null {
    return entry
      ? {
          local: new Set(entry.botIds),
          other: new Set(entry.otherBotIds ?? []),
          status: entry.status,
        }
      : null;
  }

  async function refreshRoster(
    channel: string,
  ): Promise<{ local: Set<string>; other: Set<string>; status: "ok" | "unknown" } | null> {
    if (!channel) return rosterOf(byChannel.get(channel));
    try {
      const users = await listMembers(channel);
      write(channel, users, "ok");
      const entry = byChannel.get(channel)!;
      log(
        "info",
        "members",
        channel,
        `bots=${[...entry.botIds].join(",") || "-"}`,
        `other=${[...entry.otherBotIds].join(",") || "-"}`,
      );
      return rosterOf(entry);
    } catch (error) {
      log("warn", "members-failed", channel, errorMessage(error));
      byChannel.set(channel, {
        botIds: allBots(),
        otherBotIds: new Set(),
        status: "unknown",
        at: now(),
      });
      return rosterOf(byChannel.get(channel));
    }
  }

  return {
    isMembershipEvent,

    /** @returns {Set<string> | null} null when the channel has never been refreshed */
    present(channel: string): Set<string> | null {
      const entry = byChannel.get(channel);
      return entry ? new Set(entry.botIds) : null;
    },

    roster(channel: string) {
      return rosterOf(byChannel.get(channel));
    },

    status(channel: string) {
      return byChannel.get(channel)?.status ?? null;
    },

    async refresh(channel: string): Promise<Set<string>> {
      const roster = await refreshRoster(channel);
      return new Set(roster?.local ?? []);
    },

    /** @returns {{local: Set<string>, other: Set<string>, status: "ok" | "unknown"}} */
    async rosterOrRefresh(
      channel: string,
    ): Promise<{ local: Set<string>; other: Set<string>; status: "ok" | "unknown" } | null> {
      const held = byChannel.get(channel);
      if (held && now() - held.at < ttlMs) return rosterOf(held);
      return refreshRoster(channel);
    },

    /** Ensure a channel is loaded and fresh; stale or unknown entries refresh. */
    async presentOrRefresh(channel: string): Promise<Set<string>> {
      const held = byChannel.get(channel);
      if (held && now() - held.at < ttlMs) return new Set(held.botIds);
      const roster = await refreshRoster(channel);
      return new Set(roster?.local ?? []);
    },

    apply(event: SlackEvent | null | undefined): boolean {
      if (!event || !isMembershipEvent(event)) return false;
      const channel = event.channel;
      const user = event.user;
      if (!channel || !user) return false;
      const localBotId = userToBot.get(user);
      const otherBot = !localBotId && Boolean(directory?.isBot?.(user));
      if (!localBotId && !otherBot) return false;

      let entry = byChannel.get(channel);
      if (!entry) {
        entry = { botIds: new Set(), otherBotIds: new Set(), status: "ok", at: now() };
        byChannel.set(channel, entry);
      }
      if (entry.status === "unknown") return false;
      entry.at = now();
      const joining = event.type === "member_joined_channel" || event.type === "group_join";
      if (localBotId) {
        if (joining) entry.botIds.add(localBotId);
        else entry.botIds.delete(localBotId);
        log("info", "members-event", event.type, channel, localBotId);
      } else {
        if (joining) entry.otherBotIds.add(user);
        else entry.otherBotIds.delete(user);
        log("info", "members-event", event.type, channel, user);
      }
      return true;
    },
  };
}

export async function listConversationMembers(
  api: SlackApiFn,
  channel: string,
): Promise<Set<string>> {
  const users = new Set<string>();
  let cursor: string | undefined;
  do {
    const params: Record<string, unknown> = { channel, limit: 200 };
    if (cursor) params.cursor = cursor;
    const res = await api("conversations.members", params);
    if (!res?.ok) throw new Error(`conversations.members ${res?.error ?? "unknown"}`);
    for (const id of res.members ?? []) users.add(String(id));
    cursor = res.response_metadata?.next_cursor || "";
  } while (cursor);
  return users;
}
