import test from "node:test";
import assert from "node:assert/strict";
import { createMemberCache } from "../src/platforms/slack-membership.mjs";
import { MAX_RELAY_HOPS, acceptsAuthor, mentionedUserIds, mentionsBot, pruneThreadSpeak, relayHopVerdict, repliesToBotMessage, routeInbound } from "../src/platforms/slack-route.mjs";

const bots = {
  pi: { botUser: "UPI", botId: "BPI", botToken: "xoxb-pi", appToken: "xapp-pi" },
  grok: { botUser: "UGROK", botId: "BGROK", botToken: "xoxb-grok", appToken: "xapp-grok" },
};

const base = { channel: "CTEST", ts: "1792558469.808939", text: "hello", user: "UTEST" };

test("TC-MB7 single present bot wakes without a mention", () => {
  const targets = routeInbound(base, { bots, members: new Set(["pi"]), allowedUser: "UTEST" });
  assert.deepEqual(targets, [{ botId: "pi", thread: base.ts }]);
});

test("TC-MB7b two present bots ignore a bare message", () => {
  const targets = routeInbound(base, { bots, members: new Set(["pi", "grok"]), allowedUser: "UTEST" });
  assert.deepEqual(targets, []);
});

test("TC-MB7c two present bots wake only the mentioned ones", () => {
  const both = routeInbound(
    { ...base, text: "hi <@UPI> and <@UGROK|grok>" },
    { bots, members: new Set(["pi", "grok"]), allowedUser: "UTEST" },
  );
  assert.deepEqual(
    both.map((t) => t.botId).sort(),
    ["grok", "pi"],
  );

  const onlyGrok = routeInbound(
    { ...base, text: "only <@UGROK>" },
    { bots, members: new Set(["pi", "grok"]), allowedUser: "UTEST" },
  );
  assert.deepEqual(onlyGrok, [{ botId: "grok", thread: base.ts }]);
});

test("TC-MB7d a bare thread reply wakes only the exclusive speaker", () => {
  const owned = new Set(["pi"]);
  const targets = routeInbound(
    { ...base, thread_ts: "1792558000.000100", text: "继续" },
    {
      bots,
      members: new Set(["pi", "grok"]),
      allowedUser: "UTEST",
      threadOwner: (thread, botId) => thread === "1792558000.000100" && owned.has(botId),
    },
  );
  assert.deepEqual(targets, [{ botId: "pi", thread: "1792558000.000100" }]);
});

test("TC-MB7g @another bot in a owned thread wakes only the mentioned bot", () => {
  const owned = new Set(["grok"]);
  const targets = routeInbound(
    { ...base, thread_ts: "1792558000.000100", text: "hey <@UPI> 换你" },
    {
      bots,
      members: new Set(["pi", "grok"]),
      allowedUser: "UTEST",
      threadOwner: (thread, botId) => thread === "1792558000.000100" && owned.has(botId),
    },
  );
  assert.deepEqual(targets, [{ botId: "pi", thread: "1792558000.000100" }], "prior speaker must shut up");
});

test("TC-MB7h Slack App bot_id mentions count as a wake", () => {
  assert.equal(mentionsBot({ text: "hey <@BPI>" }, bots.pi), true);
  assert.equal(mentionsBot({ text: "hey <@BPI>" }, bots.grok), false);
  const targets = routeInbound(
    { ...base, thread_ts: "1792558000.000100", text: "<@BPI> 心情如何" },
    {
      bots,
      members: new Set(["pi", "grok"]),
      allowedUser: "UTEST",
      threadOwner: () => true,
    },
  );
  assert.deepEqual(targets, [{ botId: "pi", thread: "1792558000.000100" }]);
});

test("TC-MB7e author gate still refuses strangers", () => {
  assert.equal(acceptsAuthor({ ...base, user: "USTRANGER" }, "UTEST"), false);
  assert.deepEqual(
    routeInbound({ ...base, user: "USTRANGER", text: "<@UPI>" }, { bots, members: new Set(["pi"]), allowedUser: "UTEST" }),
    [],
  );
});

test("TC-MB7f mention helpers parse Slack mrkdwn user tokens", () => {
  assert.deepEqual([...mentionedUserIds("a <@UPI> b <@UGROK|g>")].sort(), ["UGROK", "UPI"]);
  assert.equal(mentionsBot({ text: "hey <@UPI>" }, bots.pi), true);
  assert.equal(mentionsBot({ text: "hey <@UPI>" }, bots.grok), false);
  assert.equal(repliesToBotMessage({ ...base, thread_ts: base.ts }, "pi", { threadOwner: () => true }), false);
});

test("TC-MB7i bare reply after a switch follows the new exclusive speaker only", () => {
  let speaker = "grok";
  const opts = {
    bots,
    members: new Set(["pi", "grok"]),
    allowedUser: "UTEST",
    threadOwner: (_thread, botId) => botId === speaker,
  };
  const switched = routeInbound(
    { ...base, thread_ts: "1792558000.000100", text: "<@UPI> 换你" },
    opts,
  );
  assert.deepEqual(switched.map((t) => t.botId), ["pi"]);
  speaker = "pi";
  const bare = routeInbound(
    { ...base, thread_ts: "1792558000.000100", text: "那继续" },
    opts,
  );
  assert.deepEqual(bare, [{ botId: "pi", thread: "1792558000.000100" }]);
});

test("TC-MB8 membership cache intersects channel members with configured bots", async () => {
  const calls = [];
  const cache = createMemberCache({
    bots,
    listMembers: async (channelId) => {
      calls.push(channelId);
      return new Set(["UPI", "UHUMAN", "USOMEONE"]);
    },
  });
  const present = await cache.refresh("CTEST");
  assert.deepEqual([...present], ["pi"]);
  assert.equal(cache.status("CTEST"), "ok");
  assert.equal(calls.length, 1);
});

test("TC-MB8b membership API failure treats every configured bot as present", async () => {
  const cache = createMemberCache({
    bots,
    listMembers: async () => {
      throw new Error("missing_scope");
    },
  });
  const present = await cache.refresh("CTEST");
  assert.deepEqual([...present].sort(), ["grok", "pi"]);
  assert.equal(cache.status("CTEST"), "unknown");
  const routed = routeInbound(base, { bots, members: present, allowedUser: "UTEST" });
  assert.deepEqual(routed, [], "unknown roster behaves as multi-bot: bare text wakes nobody");
});

test("TC-MB8c join and leave events update the cache without a refresh", async () => {
  const cache = createMemberCache({
    bots,
    listMembers: async () => new Set(["UPI"]),
  });
  await cache.refresh("CTEST");
  assert.deepEqual([...cache.present("CTEST")], ["pi"]);

  cache.apply({ type: "member_joined_channel", channel: "CTEST", user: "UGROK" });
  assert.deepEqual([...cache.present("CTEST")].sort(), ["grok", "pi"]);

  cache.apply({ type: "member_left_channel", channel: "CTEST", user: "UPI" });
  assert.deepEqual([...cache.present("CTEST")], ["grok"]);
});

test("TC-MB9b dual @ fans out to two route targets with the same thread", () => {
  const targets = routeInbound(
    { ...base, text: "<@UPI> <@UGROK> 一起看" },
    { bots, members: new Set(["pi", "grok"]), allowedUser: "UTEST" },
  );
  assert.equal(targets.length, 2);
  assert.equal(targets[0].thread, targets[1].thread);
  assert.deepEqual(targets.map((t) => t.botId).sort(), ["grok", "pi"]);
});

test("TC-MB33 @ of a bot that is not in the channel wakes nobody", () => {
  const one = routeInbound(
    { ...base, text: "<@UGROK> 你看下这个" },
    { bots, members: new Set(["pi"]), allowedUser: "UTEST" },
  );
  assert.deepEqual(one, [], "an absent bot's name is not a licence for the present one");

  const two = routeInbound(
    { ...base, text: "<@UGROK> 你看下这个", thread_ts: "1792558000.000100" },
    { bots, members: new Set(["pi", "grok"]), allowedUser: "UTEST", threadOwner: () => true },
  );
  assert.deepEqual(two, [{ botId: "grok", thread: "1792558000.000100" }]);
});

test("TC-MB34 a configured bot wakes another bot only through an explicit @ with a body", () => {
  const relayed = (text) =>
    routeInbound(
      { ...base, user: "UPI", text, thread_ts: "1792558000.000100" },
      { bots, members: new Set(["pi", "grok"]), allowedUser: "UTEST", relayed: true, threadOwner: () => true },
    );

  assert.deepEqual(relayed("<@UGROK> 你接着看"), [{ botId: "grok", thread: "1792558000.000100" }]);
  assert.deepEqual(relayed("我改完了，你随意"), [], "bot chatter without @ wakes nobody");
  assert.deepEqual(relayed("<@UPI> 我自己说"), [], "self mention is not a handoff");
  assert.deepEqual(
    routeInbound(
      { ...base, user: "UPI", text: "<@UGROK> 继续" },
      { bots, members: new Set(["grok"]), allowedUser: "UTEST", relayed: true },
    ),
    [{ botId: "grok", thread: base.ts }],
  );
});

test("TC-MB35 a bot author never inherits a speaker or the single-bot fallback", () => {
  const bare = routeInbound(
    { ...base, user: "UPI", text: "继续", thread_ts: "1792558000.000100" },
    { bots, members: new Set(["pi", "grok"]), allowedUser: "UTEST", relayed: true, threadOwner: () => true },
  );
  assert.deepEqual(bare, []);

  const alone = routeInbound(
    { ...base, user: "UPI", text: "继续" },
    { bots, members: new Set(["grok"]), allowedUser: "UTEST", relayed: true },
  );
  assert.deepEqual(alone, [], "the single present bot must not answer another bot's idle chat");
});

test("TC-MB36 the relay budget counts one message once and stops after the budget", () => {
  let held = null;
  const hops = [];
  for (let i = 1; i <= 5; i += 1) {
    const verdict = relayHopVerdict(held, { ts: `1792559${i}.000100`, max: 4 });
    hops.push(verdict.allowed);
    held = verdict.next;
  }
  assert.deepEqual(hops, [true, true, true, true, false]);
  assert.equal(held.count, 4, "a refused hop is not counted again");

  const same = relayHopVerdict({ count: 2, ts: "1792559000.000100" }, { ts: "1792559000.000100" });
  assert.equal(same.allowed, true);
  assert.deepEqual(same.next, { count: 2, ts: "1792559000.000100" }, "the sibling socket does not double count");
});

test("TC-MB36b the default budget is sixteen and the block is announced once", () => {
  let held = null;
  for (let i = 1; i <= MAX_RELAY_HOPS; i += 1) held = relayHopVerdict(held, { ts: `1792560${i}.000100` }).next;
  assert.equal(held.count, MAX_RELAY_HOPS);
  const first = relayHopVerdict(held, { ts: "1792561000.000100" });
  const second = relayHopVerdict(first.next, { ts: "1792562000.000100" });
  assert.equal(first.allowed, false);
  assert.equal(first.firstBlock, true);
  assert.equal(second.allowed, false);
  assert.equal(second.firstBlock, false, "the thread is told once per episode, not per message");
});

test("TC-MB49 the membership cache refreshes after the TTL", async () => {
  let clock = 0;
  let members = new Set(["UPI"]);
  let fail = false;
  const calls = [];
  const cache = createMemberCache({
    bots,
    ttlMs: 1_000,
    now: () => clock,
    listMembers: async () => {
      calls.push(1);
      if (fail) throw new Error("missing_scope");
      return members;
    },
  });

  assert.deepEqual([...await cache.presentOrRefresh("CTEST")], ["pi"]);
  members = new Set(["UPI", "UGROK"]);
  clock = 500;
  assert.deepEqual([...await cache.presentOrRefresh("CTEST")], ["pi"], "inside the TTL the cache answers");
  assert.equal(calls.length, 1);

  clock = 1_500;
  assert.deepEqual([...await cache.presentOrRefresh("CTEST")].sort(), ["grok", "pi"], "a bot that joined later enters present");
  assert.equal(calls.length, 2);

  fail = true;
  clock = 3_000;
  assert.deepEqual([...await cache.presentOrRefresh("CTEST")].sort(), ["grok", "pi"], "a failure falls back to all bots");
  assert.equal(cache.status("CTEST"), "unknown");
  fail = false;
  clock = 4_100;
  assert.deepEqual([...await cache.presentOrRefresh("CTEST")].sort(), ["grok", "pi"], "an unknown entry is retried after the TTL");
  assert.equal(cache.status("CTEST"), "ok");
});

test("TC-MB50 threadSpeak is pruned by the root's age", () => {
  const now = 1_000_000;
  const kept = pruneThreadSpeak(
    { "1000.000001": ["pi"], "980.000001": ["grok"], "legacy": ["omp"] },
    now,
    10_000,
  );
  assert.deepEqual(Object.keys(kept).sort(), ["1000.000001", "legacy"], "old roots go, unparsable keys stay");
});
