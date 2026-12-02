import test from "node:test";
import assert from "node:assert/strict";
import {
  DELTA_HEADER,
  advanceWatermark,
  formatSlackDelta,
  mergePromptWithDelta,
  createThreadDeltaReader,
  threadContextHeader,
} from "../src/platforms/slack-delta.mjs";

test("TC-MB10 formatSlackDelta labels the block and skips the bot's own lines", () => {
  const { text, throughTs } = formatSlackDelta(
    [
      { ts: "1.1", user: "UUSER", text: "先说一句" },
      { ts: "1.2", user: "UPI", text: "我是 bot" },
      { ts: "1.3", user: "UUSER", text: "再说一句" },
    ],
    { botUser: "UPI", excludeTs: new Set(["1.3"]), channel: "C1", thread: "1.0" },
  );
  assert.match(text, new RegExp(DELTA_HEADER));
  assert.match(text, /channel: C1/);
  assert.match(text, /thread_ts: 1\.0/);
  assert.match(text, /紧接其后的用户消息/);
  assert.match(text, /先说一句/);
  assert.doesNotMatch(text, /我是 bot/);
  assert.doesNotMatch(text, /再说一句/);
  assert.equal(throughTs, "1.1");
});

test("TC-MB10b mergePromptWithDelta puts the data block ahead of the user line", () => {
  assert.equal(mergePromptWithDelta("你好", ""), "你好");
  assert.equal(mergePromptWithDelta("你好", "增量"), "增量\n\n你好");
  assert.equal(mergePromptWithDelta("", "增量"), "增量");
});

test("TC-MB10c advanceWatermark only moves forward", () => {
  assert.equal(advanceWatermark(null, "2.0"), "2.0");
  assert.equal(advanceWatermark("2.0", "1.9"), "2.0");
  assert.equal(advanceWatermark("2.0", "2.1"), "2.1");
  assert.equal(advanceWatermark("2.0", null), "2.0");
});

test("TC-MB10d thread delta reader prefers bot token over cookies", async () => {
  const calls = [];
  const read = createThreadDeltaReader({
    channel: "CTEST",
    readCookies: () => ({ xoxc: "c", xoxd: "d" }),
    fetchFn: async (urlOrPath, init = {}) => {
      calls.push({ url: String(urlOrPath), auth: init.headers?.Authorization ?? "", body: init.body ?? null });
      return {
        ok: true,
        json: async () => ({
          ok: true,
          messages: [
            { ts: "10.1", user: "UUSER", text: "旧" },
            { ts: "10.2", user: "UUSER", text: "新" },
          ],
        }),
      };
    },
  });
  const delta = await read({
    thread: "10.0",
    afterTs: "10.1",
    botUser: "UPI",
    botToken: "xoxb-test",
    excludeTs: new Set(),
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /conversations\.replies/);
  assert.match(calls[0].auth, /Bearer xoxb-test/);
  const body = JSON.parse(calls[0].body);
  assert.equal(body.oldest, "10.1");
  assert.equal(body.inclusive, "false");
  assert.match(delta.text, /新/);
  assert.match(delta.text, /thread_ts: 10\.0/);
  assert.equal(delta.throughTs, "10.2");
});

test("TC-MB10e empty backlog still emits thread identity", () => {
  const header = threadContextHeader({ channel: "C9", thread: "9.9" });
  assert.match(header, /channel: C9/);
  assert.match(header, /thread_ts: 9\.9/);
  const { text } = formatSlackDelta([], { channel: "C9", thread: "9.9", excludeTs: new Set(["9.9"]) });
  assert.equal(text, header);
});
