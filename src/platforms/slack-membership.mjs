const MEMBERSHIP_TYPES = new Set([
  "member_joined_channel",
  "member_left_channel",
  "group_join",
  "group_leave",
]);

export function isMembershipEvent(event) {
  return MEMBERSHIP_TYPES.has(event?.type);
}

export const MEMBER_TTL_MS = 10 * 60_000;

/**
 * Channel → present bot ids (configured bots ∩ channel members).
 * API failure marks the channel `unknown` and treats every configured bot as present (multi-bot / require @).
 * A cached entry older than `ttlMs` is refreshed, so a bot that joined while the
 * socket was offline still enters `present`.
 */
export function createMemberCache({ bots, listMembers, log = () => {}, ttlMs = MEMBER_TTL_MS, now = () => Date.now() }) {
  const botIds = Object.keys(bots ?? {});
  const userToBot = new Map();
  for (const [id, bot] of Object.entries(bots ?? {})) {
    if (bot?.botUser) userToBot.set(bot.botUser, id);
  }
  /** @type {Map<string, { botIds: Set<string>, status: "ok" | "unknown", at: number }>} */
  const byChannel = new Map();

  function allBots() {
    return new Set(botIds);
  }

  function write(channel, memberUsers, status = "ok") {
    const present = new Set();
    for (const user of memberUsers) {
      const id = userToBot.get(user);
      if (id) present.add(id);
    }
    byChannel.set(channel, { botIds: present, status, at: now() });
    return present;
  }

  return {
    isMembershipEvent,

    /** @returns {Set<string> | null} null when the channel has never been refreshed */
    present(channel) {
      const entry = byChannel.get(channel);
      return entry ? new Set(entry.botIds) : null;
    },

    status(channel) {
      return byChannel.get(channel)?.status ?? null;
    },

    async refresh(channel) {
      if (!channel) return allBots();
      try {
        const users = await listMembers(channel);
        const present = write(channel, users, "ok");
        log("info", "members", channel, `bots=${[...present].join(",") || "-"}`);
        return present;
      } catch (error) {
        log("warn", "members-failed", channel, String(error?.message ?? error));
        byChannel.set(channel, { botIds: allBots(), status: "unknown", at: now() });
        return allBots();
      }
    },

    /** Ensure a channel is loaded and fresh; stale or unknown entries refresh. */
    async presentOrRefresh(channel) {
      const held = byChannel.get(channel);
      if (held && now() - held.at < ttlMs) return new Set(held.botIds);
      return this.refresh(channel);
    },

    apply(event) {
      if (!isMembershipEvent(event)) return false;
      const channel = event.channel;
      const user = event.user;
      if (!channel || !user) return false;
      const botId = userToBot.get(user);
      if (!botId) return false;

      let entry = byChannel.get(channel);
      if (!entry) {
        entry = { botIds: new Set(), status: "ok", at: now() };
        byChannel.set(channel, entry);
      }
      if (entry.status === "unknown") return false;
      entry.at = now();

      if (event.type === "member_joined_channel" || event.type === "group_join") entry.botIds.add(botId);
      else entry.botIds.delete(botId);
      log("info", "members-event", event.type, channel, botId);
      return true;
    },
  };
}

export async function listConversationMembers(api, channel) {
  const users = new Set();
  let cursor;
  do {
    const params = { channel, limit: 200 };
    if (cursor) params.cursor = cursor;
    const res = await api("conversations.members", params);
    if (!res?.ok) throw new Error(`conversations.members ${res?.error ?? "unknown"}`);
    for (const id of res.members ?? []) users.add(id);
    cursor = res.response_metadata?.next_cursor || "";
  } while (cursor);
  return users;
}
