import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createNoticeService, matchNotice, MAX_PROMPT_BYTES, normalizeReply, truncatePrompt } from "../src/notices/service.mjs";
import { chatIdForThread, resolveNoticeTarget } from "../src/notices/target.mjs";
import { withHead } from "../src/notices/title.mjs";
import { emptyState } from "../src/state/schema.mjs";
import { writeJsonAtomic } from "../src/shared/json.mjs";

const now = () => Date.parse("2026-10-26T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

test("matchNotice resolves a reply id to the newest matching notice only", () => {
  const notices = {
    "ntc-1": { id: "ntc-1", platform: "slack", messageId: "m-1", sentAt: iso(1) },
    "ntc-2": { id: "ntc-2", platform: "slack", messageId: "m-1", sentAt: iso(2) },
    "ntc-3": { id: "ntc-3", platform: "feishu", messageId: "m-9", sentAt: iso(3) },
    "ntc-4": { id: "ntc-4", platform: "slack", messageId: null, sentAt: iso(4) },
  };
  assert.equal(matchNotice(notices, "slack", ["m-1"]).id, "ntc-2");
  assert.equal(matchNotice(notices, "slack", ["m-2"]), null);
  assert.equal(matchNotice(notices, "slack", []), null);
  assert.equal(matchNotice(notices, "slack", ["m-9"]), null, "a notice from the retired channel and the reply id from the live one never match");
  assert.equal(matchNotice(notices, "feishu", ["m-9"]).id, "ntc-3", "a stored notice keeps its own platform");
});

test("TC-NT3 a conversation binding keeps no text or prompt, a prompt notice keeps both", async () => {
  const state = emptyState();
  const posted = [];
  const service = createNoticeService({
    state,
    save: () => {},
    adapter: { name: "fake", postNotice: async (text) => (posted.push(text), { messageId: `m-${posted.length}` }) },
    now: () => now(),
  });
  const head = "N9000:2026-10-26T20:00:00+08:00 外部通知";
  const bound = await service.emit({ head, text: "本轮检查完成", reply: { mode: "conversation", key: "loop-fake-1-r3" } });
  assert.equal(posted[0], `${head}\n本轮检查完成`);
  assert.equal(bound.messageId, "m-1");
  assert.equal(bound.code, "N9000");
  assert.deepEqual(bound.reply, { mode: "conversation", key: "loop-fake-1-r3" });
  assert.equal(bound.text, undefined);
  assert.equal(bound.prompt, undefined);
  const plain = await service.emit({ head: "N2001:2026-10-26T20:00:00+08:00 loop 已暂停", text: "卡住了", prompt: "看情况", reply: { mode: "prompt" } });
  assert.equal(plain.text, "N2001:2026-10-26T20:00:00+08:00 loop 已暂停\n卡住了");
  assert.equal(plain.prompt, "看情况");
  assert.equal(plain.reply, undefined);
  assert.equal(service.match(["m-1"]).id, bound.id);
  assert.equal(service.match(["m-2"]).id, plain.id);
  await assert.rejects(() => service.emit({ text: "  " }), /notice needs head or text/);
});

test("TC-NT4 a reply binding needs a mode and a key", () => {
  assert.deepEqual(normalizeReply({ mode: "conversation", key: "k" }), { mode: "conversation", key: "k" });
  assert.equal(normalizeReply({ mode: "conversation" }), null);
  assert.equal(normalizeReply({ mode: "conversation", key: "  " }), null);
  assert.deepEqual(normalizeReply({ mode: "prompt" }), { mode: "prompt" });
  assert.equal(normalizeReply({ mode: "nope" }), null);
  assert.equal(normalizeReply(undefined), null);
});

test("TC-NT5 notices are never pruned on their own", () => {
  assert.equal(typeof createNoticeService({ state: emptyState(), save: () => {}, adapter: { name: "fake", postNotice: async () => ({}) } }).prune, "undefined");
});

test("TC-MB12 emit forwards botId to postNotice and stores it on the notice", async () => {
  const options = [];
  const service = createNoticeService({
    state: emptyState(),
    save: () => {},
    adapter: {
      name: "fake",
      postNotice: async (text, opts = {}) => {
        options.push(opts);
        return { messageId: `m-${options.length}` };
      },
    },
    now: () => now(),
  });
  const notice = await service.emit({ head: "N3001:2026-10-26T20:00:00+08:00 任务卡住了", text: "stall", group: "system", botId: "grok" });
  assert.deepEqual(options[0], { group: "system", botId: "grok", threadTs: null });
  assert.equal(notice.botId, "grok");
});

test("TC-NT6 the head is the first line and the payload stays below it", async () => {
  assert.equal(withHead("N9000:… 工时", "今日累计 8.8 小时"), "N9000:… 工时\n今日累计 8.8 小时");
  assert.equal(withHead("N1001:… relay 已启动", "  "), "N1001:… relay 已启动");
  const posted = [];
  const service = createNoticeService({
    state: emptyState(),
    save: () => {},
    adapter: { name: "fake", postNotice: async (text) => (posted.push(text), { messageId: `m-${posted.length}` }) },
    now: () => now(),
  });
  await service.emit({ head: "N9000:2026-10-26T20:00:00+08:00 播报", text: "本轮没有新候选", reply: { mode: "conversation", key: "k" } });
  assert.deepEqual(posted, ["N9000:2026-10-26T20:00:00+08:00 播报\n本轮没有新候选"]);
});

test("a prompt over the limit is cut without splitting a multi-byte character", () => {
  const long = "卡".repeat(MAX_PROMPT_BYTES);
  const cut = truncatePrompt(long);
  assert.equal(cut.truncated, true);
  assert.ok(Buffer.byteLength(cut.prompt) <= MAX_PROMPT_BYTES);
  assert.ok(cut.prompt.length > 0);
  assert.equal(truncatePrompt("short").truncated, false);
});

test("emit posts the text, keeps the prompt and survives a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-notices-"));
  const file = join(dir, "relay-fake.json");
  const state = emptyState();
  writeJsonAtomic(file, state);
  const posted = [];
  const adapter = {
    name: "fake",
    postNotice: async (text) => {
      posted.push(text);
      return { messageId: "m-42" };
    },
  };
  const service = createNoticeService({ state, save: () => {}, adapter, now });
  const notice = await service.emit({ head: "N2001:2026-10-26T20:00:00+08:00 loop 已暂停", text: "卡住了", prompt: "杀掉或继续" });
  assert.deepEqual(posted, ["N2001:2026-10-26T20:00:00+08:00 loop 已暂停\n卡住了"]);
  assert.equal(notice.id, "ntc-1");
  assert.equal(notice.messageId, "m-42");
  assert.equal(notice.prompt, "杀掉或继续");
  assert.equal(notice.code, "N2001");
  assert.deepEqual(Object.keys(state.notices["ntc-1"]).sort(), ["code", "id", "messageId", "platform", "prompt", "sentAt", "text"]);
  assert.equal(notice.chatId, null);
  assert.equal(service.match(["m-42"]).id, "ntc-1");

  writeJsonAtomic(file, state);
  const reloaded = JSON.parse(readFileSync(file, "utf8"));
  const restarted = createNoticeService({ state: reloaded, save: () => {}, adapter, now });
  assert.equal(restarted.match(["m-42"]).text, "N2001:2026-10-26T20:00:00+08:00 loop 已暂停\n卡住了");
  assert.equal(Object.keys(reloaded.notices).length, 1);
});

test("emit without text is rejected and an over-long prompt is truncated and logged", async () => {
  const logs = [];
  const adapter = { name: "fake", postNotice: async () => ({ messageId: "m-1" }) };
  const service = createNoticeService({ state: emptyState(), save: () => {}, adapter, now, log: (level, ...parts) => logs.push([level, ...parts].join(" ")) });
  await assert.rejects(() => service.emit({ text: "   " }), /needs head or text/);
  const notice = await service.emit({ head: "N1001:2026-10-26T20:00:00+08:00 relay 已启动", prompt: "y".repeat(MAX_PROMPT_BYTES + 100) });
  assert.ok(Buffer.byteLength(notice.prompt) <= MAX_PROMPT_BYTES);
  assert.ok(logs.some((line) => line.includes("truncated")));
});

test("emit fails loudly when the platform cannot post notices", async () => {
  const service = createNoticeService({ state: emptyState(), save: () => {}, adapter: { name: "fake" }, now });
  await assert.rejects(() => service.emit({ text: "hi" }), /cannot post notices/);
});

test("TC-NT9 a root notice keeps its own ts as the reply target; threading is opt-in", async () => {
  const state = emptyState();
  const calls = [];
  const adapter = {
    name: "slack",
    postNotice: async (...args) => {
      calls.push(args);
      return { messageId: `m-${calls.length}` };
    },
  };
  const service = createNoticeService({ state, save: () => {}, adapter, now });
  const notice = await service.emit({ text: "卡住了" });
  assert.deepEqual(calls[0][1], { group: "", threadTs: null });
  assert.equal(notice.thread, undefined);
  assert.equal(service.match([notice.messageId]).id, notice.id);

  const threaded = await service.emit({ text: "thread 内提示", threadTs: "1792558000.000100" });
  assert.deepEqual(calls[1][1], { group: "", threadTs: "1792558000.000100" });
  assert.equal(service.match(["1792558000.000100"]), null, "a reply in that thread carries the root, not the notice's own ts");
});

test("TC-NT14 a notice target is a configured group, a channel id, or the thread's own channel", () => {
  const configDir = mkdtempSync(join(tmpdir(), "relay-target-"));
  const config = { configDir, platform: () => ({ groups: { system: "CCHANSYS", hours: "CCHANHOURS" }, defaultGroup: "system" }) };

  assert.deepEqual(resolveNoticeTarget(config, { channel: "hours" }), { group: "hours" }, "a configured group name stays a group");
  assert.deepEqual(resolveNoticeTarget(config, { channel: "CCHANMAIN" }), { chatId: "CCHANMAIN" }, "a channel id is the chatId");
  assert.deepEqual(resolveNoticeTarget(config, { channel: "typo" }), { refused: "bad-channel" }, "neither is refused, never the default group");
  assert.deepEqual(resolveNoticeTarget(config, {}), {}, "no target means the default group");

  const state = { convs: { "slack-1796189699000001-pi": { chatId: "CCHANCONV" }, "th-other": { chatId: "CCHANOTHER" } } };
  assert.deepEqual(
    resolveNoticeTarget(config, { threadTs: "1796189699.000001", state }),
    { chatId: "CCHANCONV" },
    "state.convs names the thread's channel",
  );

  mkdirSync(join(configDir, "threads"), { recursive: true });
  writeFileSync(
    join(configDir, "threads", "CCHANCACHE__1796000000.000002.json"),
    JSON.stringify({ channel: "CCHANCACHE", thread: "1796000000.000002" }),
  );
  assert.deepEqual(
    resolveNoticeTarget(config, { threadTs: "1796000000.000002", state }),
    { chatId: "CCHANCACHE" },
    "the threads cache answers when no conversation owns the thread",
  );
  assert.equal(chatIdForThread({ state, configDir }, "1796000000.000002"), "CCHANCACHE");
  assert.deepEqual(
    resolveNoticeTarget(config, { threadTs: "111.000001", state }),
    { refused: "thread-unresolved" },
    "an unknown thread is refused, not rerouted",
  );
  assert.deepEqual(
    resolveNoticeTarget(config, { channel: "hours", threadTs: "111.000001", state }),
    { group: "hours" },
    "an explicit channel wins over thread resolution",
  );
});

test("TC-NT15 emit forwards chatId to postNotice and stores the posted channel", async () => {
  const options = [];
  const service = createNoticeService({
    state: emptyState(),
    save: () => {},
    adapter: {
      name: "slack",
      postNotice: async (text, opts = {}) => {
        options.push(opts);
        return { messageId: `m-${options.length}`, chatId: opts.chatId };
      },
    },
    now: () => now(),
  });
  const notice = await service.emit({
    head: "N9000:2026-10-26T20:00:00+08:00 外部通知",
    text: "thread 内",
    chatId: "CCHANCONV",
    group: "system",
    threadTs: "1796189699.000001",
  });
  assert.deepEqual(options[0], { chatId: "CCHANCONV", group: "system", threadTs: "1796189699.000001" });
  assert.equal(notice.chatId, "CCHANCONV");
});
