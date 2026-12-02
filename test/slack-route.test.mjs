import test from "node:test";
import assert from "node:assert/strict";
import { createMemberCache } from "../src/platforms/slack-membership.mjs";
import { acceptsAuthor, mentionedUserIds, mentionsBot, repliesToBotMessage, routeInbound } from "../src/platforms/slack-route.mjs";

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
