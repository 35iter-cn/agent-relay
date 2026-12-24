import { parseCommand } from "../engine.ts";
import { renderHelp } from "../help.ts";
import { ioOf, refuse } from "../io.ts";
import { advanceCursors, mergeMessages, newestTs, selectWindow, unreadableThread } from "../../../domain/threads/model.ts";
import { readThreadStore, threadStoreFile, writeThreadStore } from "../../../adapters/persistence/thread-store.ts";
import { fetchConversationMembers, fetchThreadReplies } from "../../slack/thread-reader.ts";
import { createIdentityResolver } from "../../slack/identity.ts";

const THREAD_VERBS = [
  {
    verb: "read",
    usage: "thread read [--channel <id>] [--thread <ts>] [--bot <id>] [--through <ts>] [--all]",
    detail: [
      "the incremental read of one Slack thread: JSON out, every message in the window, including the bot itself",
      "each message carries id (ts), username, user_id and user_type; members is the channel roster and members_more says another page exists",
      "channel, thread and bot default to AGENT_RELAY_CHANNEL / AGENT_RELAY_THREAD / AGENT_RELAY_BOT",
      "--through <ts> stops at that message, inclusive: a wake reads the trigger and everything before it",
      "--all ignores this bot's cursor and returns the whole cached thread — a fresh session rebuilding its context uses it; the cursor still advances",
    ],
    example: "agent-relay thread read --channel C0123 --thread 1794634082.877169 --through 1794634082.877169",
  },
];

const THREAD_SECTIONS = [
  {
    heading: "outside a wake",
    lines: [
      "a loop or a notice has no thread to read: the answer is the same JSON shape with an `unreadable` reason",
      "no-thread-in-env, need-bot, no-bot-token <id>",
    ],
  },
  { heading: "exit", lines: ["0 printed (readable or not) | 3 refused:<reason>"] },
];

const THREAD_SUMMARY = ["read one thread's messages, from the cursors the session already has", "defaults come from the environment this round runs in"];

function threadHelp() {
  return renderHelp({ title: "agent-relay thread — the conversation this round belongs to", summary: THREAD_SUMMARY, verbs: THREAD_VERBS, sections: THREAD_SECTIONS });
}

function flagText(flags: any, name: any) {
  const value = flags[name];
  return typeof value === "string" ? value.trim() : "";
}

function slackBotsOf(config: any) {
  const bots = config?.bots;
  return bots && typeof bots === "object" ? bots : {};
}

export async function readThread({ channel, thread, botId, bots, config, fetchFn = undefined, through = null, all = false, log = () => {} }: any = {}) {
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
  } catch (caught: any) {
    error = String(caught?.message ?? caught);
    stale = true;
    log("warn", "thread-read", channel, thread, error);
  }
  if (!store.messages.length) return unreadableThread({ channel, thread, bot: botId, error: error ?? "empty-thread" });
  const botUser = bots[botId]?.botUser ?? null;
  const botUsers = new Set(Object.values(bots).map((bot: any) => bot?.botUser).filter(Boolean));
  const identity = createIdentityResolver({ bots, configDir: config.configDir, fetchFn, log });
  // `--all` is for a session that has just lost its context: the cursor it still holds
  // belongs to a context that no longer exists, so the whole cached thread is the window.
  // It is a read, not a rewind: the cursor still advances to the newest message seen.
  const window = selectWindow(store.messages, { cursor: all ? null : store.cursors?.[botId], botUser, through: bound });
  store.cursors = advanceCursors(store.cursors, { botIds: [botId], through: bound ?? newestTs(store.messages) });
  store.updatedAt = new Date().toISOString();
  writeThreadStore(file, store);

  async function person(id: any, isBot: any = false) {
    const owner = Object.entries(bots).find(([, bot]: any) => bot?.botUser === String(id))?.[0] ?? null;
    const label = String(await identity.for(id, { botToken: bots[botId]?.botToken }));
    const cut = label.lastIndexOf(":");
    return {
      username: owner ?? (cut > 0 ? label.slice(0, cut) : label),
      user_id: String(id),
      user_type: owner || isBot ? "bot" : "human",
    };
  }

  let memberIds: string[] = [];
  let membersMore = false;
  try {
    const got = await fetchConversationMembers({ channel, botToken: bots[botId]?.botToken, ...(fetchFn ? { fetchFn } : {}) });
    memberIds = got.members;
    membersMore = got.more;
  } catch (caught: any) {
    log("warn", "thread-members", channel, String(caught?.message ?? caught));
  }
  const members = await Promise.all(memberIds.map((id: any) => person(id)));
  const messages = await Promise.all(
    window.messages.map(async (message: any) => ({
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

export async function handleThreadCommand(rest: any, config: any, log: any, deps: any = {}) {
  const parsed = parseCommand(threadDescriptor, rest, deps);
  if (!parsed) return;
  return threadCommand(parsed, config, log, deps);
}

async function threadCommand({ verb, flags }: any, config: any, log: any, deps: any = {}) {
  const io = ioOf(deps);
  const reject = (reason: any) => refuse(reason, { io });
  if (!verb) return reject("action-required");
  if (verb !== "read") return reject("unknown-verb");
  const env = deps.env ?? process.env;
  const channel = flagText(flags, "channel") || String(env.AGENT_RELAY_CHANNEL ?? "").trim();
  const thread = flagText(flags, "thread") || String(env.AGENT_RELAY_THREAD ?? "").trim();
  const through = flagText(flags, "through");
  const all = flags.all === true;
  const bots = slackBotsOf(config);
  const botIds = Object.keys(bots);
  const botId = flagText(flags, "bot") || String(env.AGENT_RELAY_BOT ?? "").trim() || (botIds.length === 1 ? botIds[0] : "");
  const unreadable = (error: any) => io.stdout.write(`${JSON.stringify(unreadableThread({ channel, thread, bot: botId, error }), null, 2)}\n`);
  // Outside a Slack wake (loops, notices) there is nothing to read: answer in the same shape.
  if (!channel || !thread) return unreadable("no-thread-in-env");
  if (!botId) return unreadable("need-bot");
  if (!bots[botId]?.botToken) return unreadable(`no-bot-token ${botId}`);
  const result = await readThread({ channel, thread, botId, bots, config, through, all, log, ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) });
  io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

export const threadDescriptor = {
  name: "thread",
  usage: "thread read …",
  summary: "read the thread this round belongs to",
  page: threadHelp,
  actions: ["read"],
  options: [
    ["--channel <id>", "the channel, defaults to AGENT_RELAY_CHANNEL"],
    ["--thread <ts>", "the thread, defaults to AGENT_RELAY_THREAD"],
    ["--bot <id>", "whose cursors, defaults to AGENT_RELAY_BOT"],
    ["--through <ts>", "read up to and including this message"],
    ["--all", "read the whole cached thread, ignoring this bot's cursor"],
  ],
  run: threadCommand,
};