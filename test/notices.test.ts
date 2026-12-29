import test from "node:test";
import { setLog } from "../src/application/shared/log.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  NoticeService,
  matchNotice,
  MAX_PROMPT_BYTES,
  truncatePrompt,
} from "../src/application/services/notice.ts";
import { channelForThread, resolveNoticeTarget } from "../src/adapters/slack/notice-target.ts";
import { withHead } from "../src/domain/notices/title.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { createRepositories } from "../src/adapters/persistence/repositories.ts";

const store = () => createRepositories(openStateDb(":memory:")).notices;
const now = () => Date.parse("2026-10-26T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

test("matchNotice resolves a reply id to the newest matching notice only", () => {
  const notices = {
    "ntc-1": { id: "ntc-1", platform: "slack", messageId: "m-1", sentAt: iso(1) },
    "ntc-2": { id: "ntc-2", platform: "slack", messageId: "m-1", sentAt: iso(2) },
    "ntc-4": { id: "ntc-4", platform: "slack", messageId: null, sentAt: iso(4) },
  };
  assert.equal(matchNotice(notices, ["m-1"]).id, "ntc-2");
  assert.equal(matchNotice(notices, ["m-2"]), null);
  assert.equal(matchNotice(notices, []), null);
});

test("TC-NT3 a notice keeps its body and its prompt", async () => {
  const posted = [];
  const service = new NoticeService({
    store: store(),
    adapter: {
      name: "fake",
      postNotice: async (text) => (posted.push(text), { messageId: `m-${posted.length}` }),
    },
    now: () => now(),
  });
  const head = "N9000:2026-10-26T20:00:00+08:00 External notice";
  const plain = await service.emit({ head, text: "this round's check is complete" });
  assert.equal(posted[0], `${head}\nthis round's check is complete`);
  assert.equal(plain.messageId, "m-1");
  assert.equal(plain.code, "N9000");
  assert.equal(plain.text, `${head}\nthis round's check is complete`);
  assert.equal(plain.prompt, "");
  const prompted = await service.emit({
    head: "N2001:2026-10-26T20:00:00+08:00 Loop paused",
    text: "stuck",
    prompt: "see how it goes",
  });
  assert.equal(prompted.text, "N2001:2026-10-26T20:00:00+08:00 Loop paused\nstuck");
  assert.equal(prompted.prompt, "see how it goes");
  assert.equal(service.match(["m-1"]).id, plain.id);
  assert.equal(service.match(["m-2"]).id, prompted.id);
  await assert.rejects(() => service.emit({ text: "  " }), /notice needs head or text/);
});

test("TC-NT4 a conversation binding is gone: the key is ignored and the body is kept", async () => {
  const posted = [];
  const service = new NoticeService({
    store: store(),
    adapter: {
      name: "fake",
      postNotice: async (text) => (posted.push(text), { messageId: `m-${posted.length}` }),
    },
    now: () => now(),
  });
  const notice = await service.emit({
    head: "N9000:2026-10-26T20:00:00+08:00 broadcast",
    text: "this round's check is complete",
    reply: { mode: "conversation", key: "loop-fake-1-r3" },
  });
  assert.equal(notice.reply, undefined, "a notice cannot point its reply at another conversation");
  assert.equal(
    notice.text,
    "N9000:2026-10-26T20:00:00+08:00 broadcast\nthis round's check is complete",
  );
  assert.equal(posted.length, 1);
});

test("TC-NT5 notices are never pruned on their own", () => {
  assert.equal(
    typeof new NoticeService({
      store: store(),
      adapter: { name: "fake", postNotice: async () => ({}) },
    }).prune,
    "undefined",
  );
});

test("TC-MB12 emit forwards botId to postNotice and stores it on the notice", async () => {
  const options = [];
  const service = new NoticeService({
    store: store(),
    adapter: {
      name: "fake",
      postNotice: async (text, opts = {}) => {
        options.push(opts);
        return { messageId: `m-${options.length}` };
      },
    },
    now: () => now(),
  });
  const notice = await service.emit({
    head: "N3001:2026-10-26T20:00:00+08:00 The job is stuck",
    text: "stall",
    group: "system",
    botId: "grok",
  });
  assert.deepEqual(options[0], { group: "system", botId: "grok", thread: null });
  assert.equal(notice.botId, "grok");
});

test("TC-NT6 the head is the first line and the payload stays below it", async () => {
  assert.equal(
    withHead("N9000:… worklog", "8.8 hours total today"),
    "N9000:… worklog\n8.8 hours total today",
  );
  assert.equal(withHead("N1001:… Relay started", "  "), "N1001:… Relay started");
  const posted = [];
  const service = new NoticeService({
    store: store(),
    adapter: {
      name: "fake",
      postNotice: async (text) => (posted.push(text), { messageId: `m-${posted.length}` }),
    },
    now: () => now(),
  });
  await service.emit({
    head: "N9000:2026-10-26T20:00:00+08:00 broadcast",
    text: "no new candidates this round",
  });
  assert.deepEqual(posted, [
    "N9000:2026-10-26T20:00:00+08:00 broadcast\nno new candidates this round",
  ]);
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
  const file = join(dir, "relay-fake.db");
  const db = openStateDb(file);
  const repos = createRepositories(db);
  const posted = [];
  const adapter = {
    name: "fake",
    postNotice: async (text) => {
      posted.push(text);
      return { messageId: "m-42" };
    },
  };
  const service = new NoticeService({ store: repos.notices, adapter, now });
  const notice = await service.emit({
    head: "N2001:2026-10-26T20:00:00+08:00 Loop paused",
    text: "stuck",
    prompt: "kill or continue",
  });
  assert.deepEqual(posted, ["N2001:2026-10-26T20:00:00+08:00 Loop paused\nstuck"]);
  assert.equal(notice.id, "ntc-1");
  assert.equal(notice.messageId, "m-42");
  assert.equal(notice.prompt, "kill or continue");
  assert.equal(notice.code, "N2001");
  assert.equal(notice.channel, null);
  assert.equal(service.match(["m-42"]).id, "ntc-1");

  const restarted = new NoticeService({
    store: createRepositories(openStateDb(file)).notices,
    adapter,
    now,
  });
  assert.equal(
    restarted.match(["m-42"]).text,
    "N2001:2026-10-26T20:00:00+08:00 Loop paused\nstuck",
  );
  assert.equal(db.query("SELECT count(*) AS c FROM notices").get().c, 1);
  db.close();
});

test("emit without text is rejected and an over-long prompt is truncated and logged", async () => {
  const logs = [];
  setLog((level, ...parts) => logs.push([level, ...parts].join(" ")));
  const adapter = { name: "fake", postNotice: async () => ({ messageId: "m-1" }) };
  const service = new NoticeService({
    store: store(),
    adapter,
    now,
  });
  await assert.rejects(() => service.emit({ text: "   " }), /needs head or text/);
  const notice = await service.emit({
    head: "N1001:2026-10-26T20:00:00+08:00 Relay started",
    prompt: "y".repeat(MAX_PROMPT_BYTES + 100),
  });
  assert.ok(Buffer.byteLength(notice.prompt) <= MAX_PROMPT_BYTES);
  assert.ok(logs.some((line) => line.includes("truncated")));
});

test("TC-NT9 a root notice keeps its own ts as the reply target; threading is opt-in", async () => {
  const calls = [];
  const adapter = {
    name: "slack",
    postNotice: async (...args) => {
      calls.push(args);
      return { messageId: `m-${calls.length}` };
    },
  };
  const service = new NoticeService({ store: store(), adapter, now });
  const notice = await service.emit({ text: "stuck" });
  assert.deepEqual(calls[0][1], { group: "", thread: null });
  assert.equal(notice.thread, undefined);
  assert.equal(service.match([notice.messageId]).id, notice.id);

  await service.emit({ text: "hint inside the thread", thread: "1792558000.000100" });
  assert.deepEqual(calls[1][1], { group: "", thread: "1792558000.000100" });
  assert.equal(
    service.match(["1792558000.000100"]),
    null,
    "a reply in that thread carries the root, not the notice's own ts",
  );
});

test("TC-NT14 a notice target is a configured group, a channel id, or the thread's own channel", () => {
  const configDir = mkdtempSync(join(tmpdir(), "relay-target-"));
  const config = {
    configDir,
    groups: [
      { name: "system", channel: "CCHANSYS" },
      { name: "hours", channel: "CCHANHOURS" },
    ],
  };

  assert.deepEqual(
    resolveNoticeTarget(config, { channel: "hours" }),
    { group: "hours" },
    "a configured group name stays a group",
  );
  assert.deepEqual(
    resolveNoticeTarget(config, { channel: "CCHANMAIN" }),
    { channel: "CCHANMAIN" },
    "a channel id is the channel",
  );
  assert.deepEqual(
    resolveNoticeTarget(config, { channel: "typo" }),
    { refused: "bad-channel" },
    "neither is refused, never the default group",
  );
  assert.deepEqual(resolveNoticeTarget(config, {}), {}, "no target means the default group");

  const state = {
    convs: {
      "slack-1796189699000001-pi": { channel: "CCHANCONV" },
      "th-other": { channel: "CCHANOTHER" },
    },
  };
  assert.deepEqual(
    resolveNoticeTarget(config, { thread: "1796189699.000001", state }),
    { channel: "CCHANCONV" },
    "state.convs names the thread's channel",
  );

  mkdirSync(join(configDir, "threads"), { recursive: true });
  writeFileSync(
    join(configDir, "threads", "CCHANCACHE__1796000000.000002.json"),
    JSON.stringify({ channel: "CCHANCACHE", thread: "1796000000.000002" }),
  );
  assert.deepEqual(
    resolveNoticeTarget(config, { thread: "1796000000.000002", state }),
    { channel: "CCHANCACHE" },
    "the threads cache answers when no conversation owns the thread",
  );
  assert.equal(channelForThread({ state, configDir }, "1796000000.000002"), "CCHANCACHE");
  assert.deepEqual(
    resolveNoticeTarget(config, { thread: "111.000001", state }),
    { refused: "thread-unresolved" },
    "an unknown thread is refused, not rerouted",
  );
  assert.deepEqual(
    resolveNoticeTarget(config, { channel: "hours", thread: "111.000001", state }),
    { group: "hours" },
    "an explicit channel wins over thread resolution",
  );
});

test("TC-NT15 emit forwards channel to postNotice and stores the posted channel", async () => {
  const options = [];
  const service = new NoticeService({
    store: store(),
    adapter: {
      name: "slack",
      postNotice: async (text, opts = {}) => {
        options.push(opts);
        return { messageId: `m-${options.length}`, channel: opts.channel };
      },
    },
    now: () => now(),
  });
  const notice = await service.emit({
    head: "N9000:2026-10-26T20:00:00+08:00 ",
    text: "inside the thread",
    channel: "CCHANCONV",
    group: "system",
    thread: "1796189699.000001",
  });
  assert.deepEqual(options[0], {
    channel: "CCHANCONV",
    group: "system",
    thread: "1796189699.000001",
  });
  assert.equal(notice.channel, "CCHANCONV");
});
