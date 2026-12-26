import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  advanceCursors,
  mergeMessages,
  newestTs,
  selectWindow,
} from "../src/domain/threads/model.ts";
import { threadStoreFile } from "../src/adapters/persistence/thread-store.ts";
import { fetchThreadReplies } from "../src/adapters/slack/thread-reader.ts";
import { handleThreadCommand, readThread } from "../src/adapters/cli/commands/threads.ts";
import { makeCliIo } from "./fixtures/cli-io.ts";

const BOT = "UBOTPI";

function fakeConfig() {
  const configDir = mkdtempSync(join(tmpdir(), "relay-threads-"));
  return {
    configDir,
    bots: {
      pi: { name: "pi", botToken: "xoxb-test", botUser: BOT },
      grok: { name: "grok", botToken: "xoxb-grok", botUser: "UBOTGROK" },
    },
  };
}

function replyFetch(pages, users = { UHAO: "Hao" }) {
  const calls = [];
  const queue = [...pages];
  const fetchFn = (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("users.info")) {
      const id = new URLSearchParams(String(init.body)).get("user");
      const name = users[id];
      return Promise.resolve({
        json: async () =>
          name ? { ok: true, user: { name } } : { ok: false, error: "user_not_found" },
      });
    }
    if (String(url).includes("conversations.members")) {
      return Promise.resolve({
        json: async () => ({
          ok: true,
          members: ["UHAO", "UBOTPI", "UBOTGROK"],
          response_metadata: { next_cursor: "" },
        }),
      });
    }
    const body = queue.shift() ?? { ok: true, messages: [], has_more: false };
    return Promise.resolve({ json: async () => body });
  };
  return { fetchFn, calls };
}

const msg = (ts, text, user = "UHAO") => ({ ts, text, user });

test("TC-MB20 windows start after the bot cursor and keep its own messages marked self", () => {
  const messages = mergeMessages([msg("1.0", "one"), msg("2.0", "two", BOT), msg("3.0", "three")]);
  assert.deepEqual(
    messages.map((m) => m.id),
    ["1.0", "2.0", "3.0"],
    "dedupe keeps Slack order",
  );

  const first = selectWindow(messages, { cursor: null, botUser: BOT });
  assert.deepEqual(
    first.messages.map((m) => m.id),
    ["1.0", "2.0", "3.0"],
    "own messages are returned by default",
  );
  assert.deepEqual(
    first.messages.map((m) => m.self),
    [false, true, false],
    "self marks the bot's own line, author stays",
  );
  assert.equal(first.messages[1].author, BOT);
  assert.equal(first.latest, "3.0");

  const afterReply = selectWindow(messages, { cursor: "3.0", botUser: BOT });
  assert.deepEqual(afterReply.messages, [], "nothing new after the cursor");
  assert.equal(afterReply.latest, null);
});

test("TC-MB21 cursors are per bot: reading as pi leaves grok's window untouched", () => {
  const cursors = advanceCursors({}, { botIds: ["pi"], through: "5.0" });
  assert.equal(cursors.pi, "5.0");
  assert.equal(cursors.grok, undefined);
  assert.equal(
    advanceCursors(cursors, { botIds: ["pi"], through: "4.0" }).pi,
    "5.0",
    "cursors never move backwards",
  );
});

test("TC-MB22 the Slack read is form-encoded — a JSON body answers invalid_arguments", async () => {
  const { fetchFn, calls } = replyFetch([
    { ok: true, messages: [msg("1.0", "hi")], has_more: false },
  ]);
  const messages = await fetchThreadReplies({
    channel: "C1",
    thread: "1.0",
    botToken: "xoxb-test",
    fetchFn,
  });
  assert.equal(messages.length, 1);
  const reply = calls.find((call) => call.url.includes("conversations.replies"));
  assert.ok(reply);
  assert.match(reply.init.headers["Content-Type"], /application\/x-www-form-urlencoded/);
  assert.equal(typeof reply.init.body, "string");
  assert.match(reply.init.body, /channel=C1/);
  assert.match(reply.init.body, /ts=1\.0/);
});

test("TC-MB23 pagination follows has_more and keeps every page", async () => {
  const { fetchFn, calls } = replyFetch([
    {
      ok: true,
      messages: [msg("1.0", "a")],
      has_more: true,
      response_metadata: { next_cursor: "next" },
    },
    { ok: true, messages: [msg("2.0", "b")], has_more: false },
  ]);
  const messages = await fetchThreadReplies({
    channel: "C1",
    thread: "1.0",
    botToken: "xoxb-test",
    fetchFn,
  });
  assert.deepEqual(
    messages.map((m) => m.id),
    ["1.0", "2.0"],
  );
  const replies = calls.filter((call) => call.url.includes("conversations.replies"));
  assert.equal(replies.length, 2);
  assert.match(replies[1].init.body, /cursor=next/);
});

test("TC-MB24 a read returns the delta including its own lines, advances only that bot's cursor, and caches the thread", async () => {
  const config = fakeConfig();
  const first = replyFetch([
    {
      ok: true,
      messages: [
        msg("1796189699.000001", "first message"),
        msg("1796189700.000002", "sent by myself", BOT),
      ],
      has_more: false,
    },
  ]);
  const one = await readThread({
    channel: "C1",
    thread: "1796189699.000001",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn: first.fetchFn,
  });
  assert.equal(one.ok, true);
  assert.deepEqual(
    one.messages.map((m) => m.content),
    ["first message", "sent by myself"],
  );
  assert.deepEqual(
    one.messages.map((m) => m.user_type),
    ["human", "bot"],
  );
  assert.equal(one.latest, "1796189700.000002");
  assert.equal(
    one.cursor,
    "1796189700.000002",
    "the cursor follows the newest message, own reply included",
  );

  const second = replyFetch([
    {
      ok: true,
      messages: [
        msg("1796189701.000003", "new message"),
        msg("1796189702.000004", "I replied again", BOT),
      ],
      has_more: false,
    },
  ]);
  const two = await readThread({
    channel: "C1",
    thread: "1796189699.000001",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn: second.fetchFn,
  });
  assert.deepEqual(
    two.messages.map((m) => m.content),
    ["new message", "I replied again"],
    "the bot's own reply is visible on the next read",
  );
  assert.deepEqual(
    two.messages.map((m) => m.user_type),
    ["human", "bot"],
  );
  assert.equal(two.latest, "1796189702.000004");
  assert.match(
    second.calls[0].init.body,
    /oldest=1796189700\.000002/,
    "only new messages are fetched",
  );

  const third = replyFetch([]);
  const three = await readThread({
    channel: "C1",
    thread: "1796189699.000001",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn: third.fetchFn,
  });
  assert.deepEqual(three.messages, [], "a re-read never repeats what the cursor already passed");
  assert.equal(three.cursor, "1796189702.000004", "the cursor never moves backwards");

  const cache = JSON.parse(
    readFileSync(threadStoreFile(config.configDir, "C1", "1796189699.000001"), "utf8"),
  );
  assert.deepEqual(Object.keys(cache.cursors), ["pi"]);
  assert.equal(cache.messages.length, 4, "the cache keeps the whole thread");
});

test("TC-MB52 --all replays the whole cached thread for a session that lost its context", async () => {
  const config = fakeConfig();
  const first = replyFetch([
    {
      ok: true,
      messages: [msg("1.0", "first message"), msg("2.0", "second message")],
      has_more: false,
    },
  ]);
  const one = await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn: first.fetchFn,
  });
  assert.deepEqual(
    one.messages.map((m) => m.content),
    ["first message", "second message"],
  );

  const warm = replyFetch([]);
  const after = await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn: warm.fetchFn,
  });
  assert.deepEqual(after.messages, [], "The cursor has passed; an ordinary read returns nothing");

  const replay = replyFetch([]);
  const all = await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn: replay.fetchFn,
    all: true,
  });
  assert.deepEqual(
    all.messages.map((m) => m.content),
    ["first message", "second message"],
    "the whole thread replayed",
  );
  assert.equal(all.cursor, "2.0", "The cursor advances as usual, never rewinds");
});

test("TC-MB25 a failed fetch still answers from cache and says it is stale", async () => {
  const config = fakeConfig();
  const good = replyFetch([{ ok: true, messages: [msg("1.0", "in the cache")], has_more: false }]);
  await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn: good.fetchFn,
  });
  const failing = () => Promise.reject(new Error("network down"));
  const result = await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "grok",
    bots: config.bots,
    config,
    fetchFn: failing,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stale, true);
  assert.deepEqual(
    result.messages.map((m) => m.content),
    ["in the cache"],
    "grok reads the same cache with its own cursor",
  );
});

test("TC-MB26 an unreadable thread answers in the same shape instead of throwing", async () => {
  const config = fakeConfig();
  const { fetchFn } = replyFetch([{ ok: false, error: "thread_not_found" }]);
  const result = await readThread({
    channel: "C1",
    thread: "9.9",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /thread_not_found/);
  assert.match(result.hint, /do not retry/);
});

test("TC-MB27 the command defaults to env, prints JSON, and answers unreadable outside a Slack wake", async () => {
  const config = fakeConfig();
  const { fetchFn, calls } = replyFetch([
    { ok: true, messages: [msg("1.0", "obtained from env")], has_more: false },
  ]);
  const cli = makeCliIo();
  await handleThreadCommand(["read"], config, () => {}, {
    env: { AGENT_RELAY_CHANNEL: "C9", AGENT_RELAY_THREAD: "1.0", AGENT_RELAY_BOT: "pi" },
    fetchFn,
    io: cli.io,
  });
  const out = JSON.parse(cli.out.pop());
  assert.equal(out.channel, "C9");
  assert.equal(out.bot, "pi");

  await handleThreadCommand(["read"], config, () => {}, { env: {}, fetchFn, io: cli.io });
  const missing = JSON.parse(cli.out.pop());
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "no-thread-in-env");
  const replyCalls = calls.filter((call) => call.url.includes("conversations.replies"));
  assert.equal(replyCalls.length, 1, "the env-less call never hits the network");
  assert.equal(newestTs([]), null);
});

test("TC-MB31 authors read as username + user_id; mentions stay in Slack form", async () => {
  const config = fakeConfig();
  const { fetchFn } = replyFetch(
    [
      {
        ok: true,
        messages: [
          msg("1.0", "<@UBOTPI> take a look at <@UOTHER|someone>'s message"),
          msg("2.0", "myself", BOT),
        ],
        has_more: false,
      },
    ],
    { UHAO: "Hao", UOTHER: "Ross" },
  );
  const out = await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn,
  });
  assert.equal(out.messages[0].username, "Hao", "a human author reads as a name");
  assert.equal(out.messages[0].user_id, "UHAO");
  assert.equal(out.messages[0].user_type, "human");
  assert.equal(out.messages[1].username, "pi");
  assert.equal(out.messages[1].user_id, "UBOTPI");
  assert.equal(
    out.messages[1].user_type,
    "bot",
    "a configured bot is typed bot even without bot_id",
  );
  assert.equal(
    out.messages[0].content,
    "<@UBOTPI> take a look at <@UOTHER|someone>'s message",
    "mentions stay in Slack's native form",
  );
  assert.deepEqual(
    out.members.map((m) => [m.username, m.user_id, m.user_type]),
    [
      ["Hao", "UHAO", "human"],
      ["pi", "UBOTPI", "bot"],
      ["grok", "UBOTGROK", "bot"],
    ],
  );
  assert.equal(out.members_more, false);
  const cache = JSON.parse(readFileSync(join(config.configDir, "users.json"), "utf8"));
  assert.equal(cache.UHAO.name, "Hao");
});

test("TC-MB32 a name that cannot be resolved falls back to the raw id, never to a guess", async () => {
  const config = fakeConfig();
  const { fetchFn } = replyFetch(
    [{ ok: true, messages: [msg("1.0", "<@UGHOST> are you there?")], has_more: false }],
    {},
  );
  const out = await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn,
  });
  assert.equal(out.messages[0].username, "unknown");
  assert.equal(out.messages[0].user_id, "UHAO");
  assert.equal(out.messages[0].user_type, "human");
  assert.equal(out.messages[0].content, "<@UGHOST> are you there?");
});

test("TC-MB42 --through caps the window at the trigger and stops the cursor there", () => {
  const messages = mergeMessages([msg("1.0", "one"), msg("2.0", "two"), msg("3.0", "three")]);
  const window = selectWindow(messages, { cursor: "1.0", botUser: BOT, through: "2.0" });
  assert.deepEqual(
    window.messages.map((m) => m.id),
    ["2.0"],
  );
  assert.equal(window.latest, "2.0");
});

test("TC-MB43 a wake round reads up to A; a later round still sees B", async () => {
  const config = fakeConfig();
  const first = replyFetch([
    {
      ok: true,
      messages: [msg("1796189699.000001", "A"), msg("1796189700.000002", "B")],
      has_more: false,
    },
  ]);
  const one = await readThread({
    channel: "C1",
    thread: "1796189699.000001",
    botId: "pi",
    bots: config.bots,
    config,
    through: "1796189699.000001",
    fetchFn: first.fetchFn,
  });
  assert.deepEqual(
    one.messages.map((m) => m.content),
    ["A"],
    "B was sent later and is not this round's instruction",
  );
  assert.equal(one.latest, "1796189699.000001");
  assert.equal(one.cursor, "1796189699.000001", "the cursor must not swallow B");

  const second = replyFetch([{ ok: true, messages: [], has_more: false }]);
  const two = await readThread({
    channel: "C1",
    thread: "1796189699.000001",
    botId: "pi",
    bots: config.bots,
    config,
    through: "1796189700.000002",
    fetchFn: second.fetchFn,
  });
  assert.deepEqual(
    two.messages.map((m) => m.content),
    ["B"],
    "B belongs to its own round",
  );
  assert.equal(two.latest, "1796189700.000002");
});

test("TC-MB44 an empty through window still returns the trigger message", () => {
  const messages = mergeMessages([msg("1.0", "old"), msg("2.0", "trigger"), msg("3.0", "later")]);
  const window = selectWindow(messages, { cursor: "3.0", botUser: BOT, through: "2.0" });
  assert.deepEqual(
    window.messages.map((m) => m.id),
    ["2.0"],
    "the agent must see what it is answering",
  );
  assert.equal(window.latest, "2.0");
});

test("TC-MB45 the CLI accepts --through and reports the bounded window", async () => {
  const config = fakeConfig();
  const { fetchFn } = replyFetch([
    { ok: true, messages: [msg("1.0", "A"), msg("2.0", "B")], has_more: false },
  ]);
  const cli = makeCliIo();
  await handleThreadCommand(["read", "--through", "1.0"], config, () => {}, {
    env: { AGENT_RELAY_CHANNEL: "C9", AGENT_RELAY_THREAD: "1.0", AGENT_RELAY_BOT: "pi" },
    fetchFn,
    io: cli.io,
  });
  const out = JSON.parse(cli.out.pop());
  assert.deepEqual(
    out.messages.map((m) => m.content),
    ["A"],
  );
  assert.equal(out.latest, "1.0");
  assert.equal(out.cursor, "1.0");
});
