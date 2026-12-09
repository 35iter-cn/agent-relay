import { parseFamily } from "../command.mjs";
import { refuse } from "../shared/refuse.mjs";
import { advanceCursors, mergeMessages, newestTs, selectWindow, unreadableThread } from "./model.mjs";
import { readThreadStore, threadStoreFile, writeThreadStore } from "./store.mjs";
import { fetchConversationMembers, fetchThreadReplies } from "./slack.mjs";
import { createIdentityResolver } from "./identity.mjs";

function flagText(flags, name) {
  const value = flags[name];
  return typeof value === "string" ? value.trim() : "";
}

export function slackBotsOf(config) {
  const slack = config.slack;
  const bots = slack?.bots;
  return bots && typeof bots === "object" ? bots : {};
}

export async function readThread({ channel, thread, botId, bots, config, fetchFn = undefined, through = null, all = false, log = () => {} } = {}) {
  const file = threadStoreFile(config.configDir, channel, thread);
  const store = readThreadStore(file, { channel, thread });
  const since = newestTs(store.messages);
  const bound = String(through ?? "").trim() || null;
  let stale = false;
  let error = null;
  try {
    const fresh = await fetchThreadReplies({
      channel,
      thread,
      botToken: bots[botId]?.botToken,
      oldest: since,
      ...(fetchFn ? { fetchFn } : {}),
    });
    store.messages = mergeMessages(store.messages, fresh);
  } catch (caught) {
    error = String(caught?.message ?? caught);
    stale = true;
    log("warn", "thread-read", channel, thread, error);
  }
  if (!store.messages.length) return unreadableThread({ channel, thread, bot: botId, error: error ?? "empty-thread" });
  const botUser = bots[botId]?.botUser ?? null;
  const botUsers = new Set(Object.values(bots).map((bot) => bot?.botUser).filter(Boolean));
  const identity = createIdentityResolver({ bots, configDir: config.configDir, fetchFn, log });
  // `--all` is for a session that has just lost its context: the cursor it still holds
  // belongs to a context that no longer exists, so the whole cached thread is the window.
  // It is a read, not a rewind: the cursor still advances to the newest message seen.
  const window = selectWindow(store.messages, { cursor: all ? null : store.cursors?.[botId], botUser, through: bound });
  store.cursors = advanceCursors(store.cursors, { botIds: [botId], through: bound ?? newestTs(store.messages) });
  store.updatedAt = new Date().toISOString();
  writeThreadStore(file, store);

  async function person(id, isBot = false) {
    const owner = Object.entries(bots).find(([, bot]) => bot?.botUser === String(id))?.[0] ?? null;
    const label = String(await identity.for(id, { botToken: bots[botId]?.botToken }));
    const cut = label.lastIndexOf(":");
    return {
      username: owner ?? (cut > 0 ? label.slice(0, cut) : label),
      user_id: String(id),
      user_type: owner || isBot ? "bot" : "human",
    };
  }

  let memberIds = [];
  let membersMore = false;
  try {
    const got = await fetchConversationMembers({ channel, botToken: bots[botId]?.botToken, ...(fetchFn ? { fetchFn } : {}) });
    memberIds = got.members;
    membersMore = got.more;
  } catch (caught) {
    log("warn", "thread-members", channel, String(caught?.message ?? caught));
  }
  const members = await Promise.all(memberIds.map((id) => person(id)));
  const messages = await Promise.all(
    window.messages.map(async (message) => ({
      id: message.id,
      ...(await person(message.author, message.isBot || botUsers.has(message.author))),
      content: message.content,
    })),
  );
  return {
    ok: true,
    channel,
    thread,
    bot: botId,
    latest: window.latest,
    cursor: store.cursors[botId] ?? null,
    stale,
    messages,
    members,
    members_more: membersMore,
  };
}

export async function handleThreadCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("thread", rest);
  if (!parsed) return;
  return threadCommand(parsed, config, log, deps);
}

export async function threadCommand({ verb, flags }, config, log, deps = {}) {
  if (!verb) return refuse("action-required");
  if (verb !== "read") return refuse("unknown-verb");
  const env = deps.env ?? process.env;
  const channel = flagText(flags, "channel") || String(env.AGENT_RELAY_CHANNEL ?? "").trim();
  const thread = flagText(flags, "thread") || String(env.AGENT_RELAY_THREAD ?? "").trim();
  const through = flagText(flags, "through");
  const all = flags.all === true;
  const bots = slackBotsOf(config);
  const botIds = Object.keys(bots);
  const botId = flagText(flags, "bot") || String(env.AGENT_RELAY_BOT ?? "").trim() || (botIds.length === 1 ? botIds[0] : "");
  const unreadable = (error) => process.stdout.write(`${JSON.stringify(unreadableThread({ channel, thread, bot: botId, error }), null, 2)}\n`);
  // Outside a Slack wake (loops, notices) there is nothing to read: answer in the same shape.
  if (!channel || !thread) return unreadable("no-thread-in-env");
  if (!botId) return unreadable("need-bot");
  if (!bots[botId]?.botToken) return unreadable(`no-bot-token ${botId}`);
  const result = await readThread({ channel, thread, botId, bots, config, through, all, log, ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
