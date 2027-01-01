import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeMessages, newestTs, selectWindow } from "../src/domain/threads/model.ts";
import { threadStoreFile } from "../src/adapters/persistence/thread-store.ts";
import { fetchThreadReplies } from "../src/adapters/slack/thread-reader.ts";
import { thread, readThread } from "../src/adapters/cli/commands/threads.ts";
import { makeCliIo } from "./fixtures/cli-io.ts";
import { turnIdentity } from "./fixtures/turn-identity.ts";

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

test("TC-MB20 a page holds at most three messages, oldest first, with the bot's own line marked self", () => {
  const messages = mergeMessages([
    msg("1.0", "one"),
    msg("2.0", "two"),
    msg("3.0", "three", BOT),
    msg("4.0", "four"),
    msg("5.0", "five"),
  ]);
  assert.deepEqual(
    messages.map((m) => m.id),
    ["1.0", "2.0", "3.0", "4.0", "5.0"],
    "dedupe keeps Slack order",
  );

  const page = selectWindow(messages, { botUser: BOT });
  assert.deepEqual(
    page.messages.map((m) => m.id),
    ["3.0", "4.0", "5.0"],
    "the newest three, oldest first; own messages are included",
  );
  assert.deepEqual(
    page.messages.map((m) => m.self),
    [true, false, false],
    "self marks the bot's own line, author stays",
  );
  assert.equal(page.messages[0].author, BOT);
  assert.equal(page.latest, "5.0", "without a bound, latest is the newest message returned");
});

test("TC-MB21 --through excludes the message it names", () => {
  const messages = mergeMessages([msg("1.0", "one"), msg("2.0", "two"), msg("3.0", "three")]);
  const page = selectWindow(messages, { botUser: BOT, through: "3.0" });
  assert.deepEqual(
    page.messages.map((m) => m.id),
    ["1.0", "2.0"],
    "the named message is not part of its own page",
  );
  assert.equal(page.latest, "3.0", "latest echoes the bound this read used");

  const bottom = selectWindow(messages, { botUser: BOT, through: "1.0" });
  assert.deepEqual(bottom.messages, [], "nothing survives a bound at the oldest message");
  assert.equal(bottom.latest, "1.0");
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

test("TC-MB24 reads are time-bounded, not incremental: the same page comes back and stored cursors are ignored", async () => {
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
  assert.deepEqual(
    one.messages.map((m) => m.ts),
    ["1796189699.000001", "1796189700.000002"],
    "every message carries its Slack ts",
  );
  assert.equal("cursor" in one, false, "the output no longer carries a cursor");
  assert.equal(one.latest, "1796189700.000002");

  const file = threadStoreFile(config.configDir, "C1", "1796189699.000001");
  const cached = JSON.parse(readFileSync(file, "utf8"));
  cached.cursors = { pi: "1796189700.000002" };
  writeFileSync(file, JSON.stringify(cached));

  const warm = replyFetch([]);
  const two = await readThread({
    channel: "C1",
    thread: "1796189699.000001",
    botId: "pi",
    bots: config.bots,
    config,
    fetchFn: warm.fetchFn,
  });
  assert.deepEqual(
    two.messages.map((m) => m.content),
    ["first message", "sent by myself"],
    "a cursor left in the cache neither filters nor empties the page",
  );
  assert.equal(two.latest, "1796189700.000002");

  const cache = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(cache.cursors, undefined, "a successful read stops writing cursors");
  assert.equal(cache.messages.length, 2, "the cache keeps the whole thread");
});

test("TC-MB52 --all is no longer an argument: the command refuses it", async () => {
  const config = fakeConfig();
  const { fetchFn } = replyFetch([
    {
      ok: true,
      messages: [msg("1.0", "first message"), msg("2.0", "second message")],
      has_more: false,
    },
  ]);
  const cli = makeCliIo();
  await thread.handle(["read", "--all"], config, {
    ...turnIdentity({ channel: "C9", thread: "1.0", botId: "pi" }),
    fetchFn,
    io: cli.io,
  });
  assert.equal(cli.code(), 3);
  assert.deepEqual(cli.out, [], "no JSON page is printed for a refused flag");
  assert.match(cli.err.join(""), /--all/);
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
    "grok reads the same cached page",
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
  await thread.handle(["read"], config, {
    ...turnIdentity({ channel: "C9", thread: "1.0", botId: "pi" }),
    fetchFn,
    io: cli.io,
  });
  const out = JSON.parse(cli.out.pop());
  assert.equal(out.channel, "C9");
  assert.equal(out.bot, "pi");

  await thread.handle(["read"], config, { env: {}, fetchFn, io: cli.io });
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

test("TC-MB42 --through ends the page strictly below the named message", () => {
  const messages = mergeMessages([msg("1.0", "one"), msg("2.0", "two"), msg("3.0", "three")]);
  const window = selectWindow(messages, { botUser: BOT, through: "2.0" });
  assert.deepEqual(
    window.messages.map((m) => m.id),
    ["1.0"],
    "the bound itself stays out of its own page — that message is already in the round's prompt",
  );
  assert.equal(window.latest, "2.0");
});

test("TC-MB43 a wake round's page ends strictly below its activation ts and repeats identically", async () => {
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
    through: "1796189699.500000",
    fetchFn: first.fetchFn,
  });
  assert.deepEqual(
    one.messages.map((m) => m.content),
    ["A"],
    "the activation bound sits between A and B: only A is below it",
  );
  assert.equal(one.latest, "1796189699.500000");

  const second = replyFetch([{ ok: true, messages: [], has_more: false }]);
  const two = await readThread({
    channel: "C1",
    thread: "1796189699.000001",
    botId: "pi",
    bots: config.bots,
    config,
    through: "1796189699.500000",
    fetchFn: second.fetchFn,
  });
  assert.deepEqual(
    two.messages.map((m) => m.content),
    ["A"],
    "reading the same bound again returns the same page",
  );
  assert.equal(two.latest, "1796189699.500000");

  const three = await readThread({
    channel: "C1",
    thread: "1796189699.000001",
    botId: "pi",
    bots: config.bots,
    config,
    through: "1796189700.500000",
    fetchFn: second.fetchFn,
  });
  assert.deepEqual(
    three.messages.map((m) => m.content),
    ["A", "B"],
    "a later round with a higher activation bound sees B too",
  );
  assert.equal(three.latest, "1796189700.500000");
});

test("TC-MB44 a bound that matches no message still takes the nearest ones below it", () => {
  const messages = mergeMessages([msg("1.0", "one"), msg("2.0", "two"), msg("3.0", "three")]);
  const window = selectWindow(messages, { botUser: BOT, through: "2.5" });
  assert.deepEqual(
    window.messages.map((m) => m.id),
    ["1.0", "2.0"],
    "a schedule ts matches no message and still bounds the page by time",
  );
  assert.equal(window.latest, "2.5");
});

test("TC-MB45 the CLI accepts --through and reports the bounded window", async () => {
  const config = fakeConfig();
  const { fetchFn } = replyFetch([
    { ok: true, messages: [msg("1.0", "A"), msg("2.0", "B")], has_more: false },
  ]);
  const cli = makeCliIo();
  await thread.handle(["read", "--through", "2.0"], config, {
    ...turnIdentity({ channel: "C9", thread: "1.0", botId: "pi" }),
    fetchFn,
    io: cli.io,
  });
  const out = JSON.parse(cli.out.pop());
  assert.deepEqual(
    out.messages.map((m) => m.content),
    ["A"],
  );
  assert.equal(out.messages[0].ts, "1.0");
  assert.equal(out.latest, "2.0");
  assert.equal("cursor" in out, false);
});

test("TC-MB66 repeating --through with the oldest ts walks back without repeats", async () => {
  const config = fakeConfig();
  const { fetchFn } = replyFetch([
    {
      ok: true,
      messages: [
        msg("1.0", "one"),
        msg("2.0", "two"),
        msg("3.0", "three"),
        msg("4.0", "four"),
        msg("5.0", "five"),
      ],
      has_more: false,
    },
  ]);
  const firstPage = await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "pi",
    bots: config.bots,
    config,
    through: "5.0",
    fetchFn,
  });
  assert.deepEqual(
    firstPage.messages.map((m) => m.ts),
    ["2.0", "3.0", "4.0"],
    "the newest three strictly below the bound, oldest first",
  );

  const older = await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "pi",
    bots: config.bots,
    config,
    through: "2.0",
    fetchFn,
  });
  assert.deepEqual(
    older.messages.map((m) => m.ts),
    ["1.0"],
    "the next page starts strictly below the previous one",
  );
  const seen = new Set([
    ...firstPage.messages.map((m) => m.ts),
    ...older.messages.map((m) => m.ts),
  ]);
  assert.equal(seen.size, 4, "no message is read twice while paging back");

  const bottom = await readThread({
    channel: "C1",
    thread: "1.0",
    botId: "pi",
    bots: config.bots,
    config,
    through: "1.0",
    fetchFn,
  });
  assert.deepEqual(bottom.messages, [], "paging stops at an empty page");
});

test("TC-MB67 --through is the only bound flag and it must be seconds.microseconds", async () => {
  const config = fakeConfig();
  const { fetchFn } = replyFetch([{ ok: true, messages: [msg("1.0", "A")], has_more: false }]);
  const cli = makeCliIo();
  const env = turnIdentity({ channel: "C9", thread: "1.0", botId: "pi" });

  await thread.handle(["read", "--before", "2.0"], config, { env, fetchFn, io: cli.io });
  assert.equal(cli.code(), 3);
  assert.deepEqual(cli.out, [], "a refused command prints no page");
  assert.match(cli.err.join(""), /--before/);

  for (const bad of ["2026-12-30T09:00:00Z", "1798614845", "1.0000001"]) {
    cli.reset();
    await thread.handle(["read", "--through", bad], config, { env, fetchFn, io: cli.io });
    assert.equal(cli.code(), 3, `${bad} is refused`);
    assert.deepEqual(cli.out, [], `${bad} prints no page`);
    assert.match(cli.err.join(""), /bad-through-ts/);
  }
});

test("TC-MB68 the reading bot comes from the resolved turn: --bot refuses, resolved bot selects, missing bot answers need-bot", async () => {
  const config = fakeConfig();
  const single = { ...config, bots: { pi: config.bots.pi } };
  const base = turnIdentity({ channel: "C9", thread: "1.0", botId: null });
  const { fetchFn } = replyFetch([{ ok: true, messages: [msg("1.0", "A")], has_more: false }]);
  const cli = makeCliIo();

  await thread.handle(["read", "--bot", "grok"], config, {
    ...turnIdentity({ channel: "C9", thread: "1.0", botId: "pi" }),
    fetchFn,
    io: cli.io,
  });
  assert.equal(cli.code(), 3);
  assert.deepEqual(cli.out, [], "the flag no longer exists to pick another bot's token");
  assert.match(cli.err.join(""), /--bot/);

  cli.reset();
  await thread.handle(["read"], config, {
    ...turnIdentity({ channel: "C9", thread: "1.0", botId: "grok" }),
    fetchFn,
    io: cli.io,
  });
  assert.equal(cli.code(), 0);
  assert.deepEqual(
    JSON.parse(cli.out.pop()).messages.map((m) => m.content),
    ["A"],
    "the environment's bot reads the page",
  );

  cli.reset();
  await thread.handle(["read"], config, { ...base, fetchFn, io: cli.io });
  const needBot = JSON.parse(cli.out.pop());
  assert.equal(needBot.ok, false);
  assert.equal(needBot.error, "need-bot");
  assert.equal(cli.code(), 0, "an unreadable read still answers in the same JSON shape");

  cli.reset();
  await thread.handle(["read"], single, { ...base, fetchFn, io: cli.io });
  const oneBot = JSON.parse(cli.out.pop());
  assert.equal(oneBot.ok, true);
  assert.deepEqual(
    oneBot.messages.map((m) => m.content),
    ["A"],
    "a single-bot install reads with no environment bot at all",
  );
});
