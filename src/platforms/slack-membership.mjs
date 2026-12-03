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

  function write(channelId, memberUsers, status = "ok") {
    const present = new Set();
    for (const user of memberUsers) {
      const id = userToBot.get(user);
      if (id) present.add(id);
    }
    byChannel.set(channelId, { botIds: present, status, at: now() });
    return present;
  }

  return {
    isMembershipEvent,

    /** @returns {Set<string> | null} null when the channel has never been refreshed */
    present(channelId) {
      const entry = byChannel.get(channelId);
      return entry ? new Set(entry.botIds) : null;
    },

    status(channelId) {
      return byChannel.get(channelId)?.status ?? null;
    },

    async refresh(channelId) {
      if (!channelId) return allBots();
      try {
        const users = await listMembers(channelId);
        const present = write(channelId, users, "ok");
        log("info", "members", channelId, `bots=${[...present].join(",") || "-"}`);
        return present;
      } catch (error) {
        log("warn", "members-failed", channelId, String(error?.message ?? error));
        byChannel.set(channelId, { botIds: allBots(), status: "unknown", at: now() });
        return allBots();
      }
    },

    /** Ensure a channel is loaded and fresh; stale or unknown entries refresh. */
    async presentOrRefresh(channelId) {
      const held = byChannel.get(channelId);
      if (held && now() - held.at < ttlMs) return new Set(held.botIds);
      return this.refresh(channelId);
    },

    apply(event) {
      if (!isMembershipEvent(event)) return false;
      const channelId = event.channel;
      const user = event.user;
      if (!channelId || !user) return false;
      const botId = userToBot.get(user);
      if (!botId) return false;

      let entry = byChannel.get(channelId);
      if (!entry) {
        entry = { botIds: new Set(), status: "ok", at: now() };
        byChannel.set(channelId, entry);
      }
      if (entry.status === "unknown") return false;
      entry.at = now();

      if (event.type === "member_joined_channel" || event.type === "group_join") entry.botIds.add(botId);
      else entry.botIds.delete(botId);
      log("info", "members-event", event.type, channelId, botId);
      return true;
    },
  };
}

export async function listConversationMembers(api, channelId) {
  const users = new Set();
  let cursor;
  do {
    const params = { channel: channelId, limit: 200 };
    if (cursor) params.cursor = cursor;
    const res = await api("conversations.members", params);
    if (!res?.ok) throw new Error(`conversations.members ${res?.error ?? "unknown"}`);
    for (const id of res.members ?? []) users.add(id);
    cursor = res.response_metadata?.next_cursor || "";
  } while (cursor);
  return users;
}
