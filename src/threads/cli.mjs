import { parseFlags } from "../shared/flags.mjs";
import { advanceCursors, mergeMessages, newestTs, selectWindow, unreadableThread } from "./model.mjs";
import { readThreadStore, threadStoreFile, writeThreadStore } from "./store.mjs";
import { fetchConversationMembers, fetchThreadReplies } from "./slack.mjs";
import { createIdentityResolver } from "./identity.mjs";

export const THREAD_ACTIONS = new Set(["read", "help"]);

export function threadUsage() {
  return [
    "usage:",
    "  agent-relay thread read [--channel <id>] [--thread <ts>] [--bot <id>] [--through <ts>]",
    "",
    "读一条 Slack thread 的增量：默认 JSON，默认返回 thread 里的全部消息，含 bot 自身。",
    "每条消息带 id（ts）/ username / user_id / user_type；members 是频道成员，members_more 表示还有下一页。",
    "channel / thread / bot 缺省时取 AGENT_RELAY_CHANNEL / AGENT_RELAY_THREAD / AGENT_RELAY_BOT。",
    "--through <ts> 读到这个消息为止（含）：唤醒轮只看触发它的那条及更早的消息。",
  ].join("\n");
}

function refused(text) {
  process.stderr.write(`refused: ${text}\n`);
  process.exitCode = 3;
}

function flagText(flags, name) {
  const value = flags[name];
  return typeof value === "string" ? value.trim() : "";
}

export function slackBotsOf(config) {
  const slack = config.platform("slack");
  const bots = slack?.bots;
  return bots && typeof bots === "object" ? bots : {};
}

export async function readThread({ channel, thread, botId, bots, config, fetchFn = undefined, through = null, log = () => {} } = {}) {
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
  const window = selectWindow(store.messages, { cursor: store.cursors?.[botId], botUser, through: bound });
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
  const [verb, ...args] = rest;
  if (!verb || verb === "help") {
    process.stdout.write(`${threadUsage()}\n`);
    return;
  }
  if (verb !== "read") {
    refused("unknown-command");
    process.stderr.write(`${threadUsage()}\n`);
    return;
  }
  const { flags } = parseFlags(args);
  const env = deps.env ?? process.env;
  const channel = flagText(flags, "channel") || String(env.AGENT_RELAY_CHANNEL ?? "").trim();
  const thread = flagText(flags, "thread") || String(env.AGENT_RELAY_THREAD ?? "").trim();
  const through = flagText(flags, "through");
  const bots = slackBotsOf(config);
  const botIds = Object.keys(bots);
  const botId = flagText(flags, "bot") || String(env.AGENT_RELAY_BOT ?? "").trim() || (botIds.length === 1 ? botIds[0] : "");
  const unreadable = (error) => process.stdout.write(`${JSON.stringify(unreadableThread({ channel, thread, bot: botId, error }), null, 2)}\n`);
  // Outside a Slack wake (loops, notices) there is nothing to read: answer in the same shape.
  if (!channel || !thread) return unreadable("no-thread-in-env");
  if (!botId) return unreadable("need-bot");
  if (!bots[botId]?.botToken) return unreadable(`no-bot-token ${botId}`);
  const result = await readThread({ channel, thread, botId, bots, config, through, log, ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
