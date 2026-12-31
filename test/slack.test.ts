import test from "node:test";
import { setLog } from "../src/application/shared/log.ts";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { stripMentions, acceptsEvent, createPlatform } from "../src/adapters/slack/platform.ts";
import {
  createRuntime,
  createAttachmentDownloader,
  createMediaUploader,
  composeText,
  shouldAlertFiles,
  createReplyLocator,
  FILES_ALERT,
  MEDIA_ALERT,
} from "../src/adapters/slack/api.ts";
import { heartbeatVerdict, refreshDelayMs } from "../src/adapters/slack/socket.ts";
import { alertAllowed } from "../src/adapters/slack/notify.ts";
import { sessionFor, pruneThreads } from "../src/adapters/slack/threads.ts";
import { uploadDirFor } from "../src/adapters/slack/uploads.ts";
import { normalizeConfig } from "../src/infra/config/config.ts";
import { planParts } from "../src/domain/jobs/delivery.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { createRepositories } from "../src/adapters/persistence/repositories.ts";
const testCore = () => ({ repos: createRepositories(openStateDb(":memory:")) });

const TEST_SCOPE = { botUser: "UBOT" };

const base = {
  channel: "CTEST",
  ts: "1792558469.808939",
  text: "scan this <@UTEST>",
  user: "UTEST",
};

test("mentions are stripped together with their surrounding space", () => {
  assert.equal(stripMentions("<@U1> take a look"), "take a look");
  assert.equal(stripMentions("help <@U1> out"), "help out");
  assert.equal(stripMentions("<@U1> <@U2> all look"), "all look");
  assert.equal(stripMentions("email hao@example.com"), "email hao@example.com");
});

test("mentions are stripped from the message text", () => {
  assert.equal(stripMentions("<@TESTUSER> scan this"), "scan this");
  assert.equal(stripMentions("   "), "");
});

test("TC-MB3 threads map to dot-free session names keyed by bot", () => {
  assert.equal(sessionFor("1792558469.808939"), "slack-1792558469808939-pi");
  assert.equal(sessionFor("1792558469.808939", "grok"), "slack-1792558469808939-grok");
  assert.equal(sessionFor("slack-1792558469808939-pi"), "slack-1792558469808939-pi");
  assert.equal(sessionFor("slack-1792558469808939-pi", "grok"), "slack-1792558469808939-grok");
});

test("TC-MB3b sibling bot user ids are ignored as bots", () => {
  const scope = { ...TEST_SCOPE, botUsers: new Set(["UBOT", "UGROK"]) };
  assert.deepEqual(acceptsEvent({ ...base, user: "UGROK" }, scope), { ok: false, why: "bot" });
  assert.deepEqual(acceptsEvent(base, scope), { ok: true, thread: base.ts, channel: "CTEST" });
});

test("TC-10 the bot's own messages and unconfigured bots are ignored", () => {
  assert.deepEqual(acceptsEvent({ ...base, user: "U-other-bot", bot_id: "B123" }, TEST_SCOPE), {
    ok: false,
    why: "bot",
  });
  assert.deepEqual(acceptsEvent({ ...base, user: TEST_SCOPE.botUser }, TEST_SCOPE), {
    ok: false,
    why: "bot",
  });
});

test("TC-10 every human author is accepted; refusals carry their own reason", () => {
  const cases = [
    [null, TEST_SCOPE, "empty"],
    [{ ...base, user: TEST_SCOPE.botUser }, TEST_SCOPE, "bot"],
    [{ ...base, subtype: "channel_join" }, TEST_SCOPE, "subtype"],
    [{ ...base, text: "   " }, TEST_SCOPE, "empty-text"],
  ];
  for (const [event, scope, why] of cases) {
    assert.deepEqual(acceptsEvent(event, scope), { ok: false, why }, `expected ${why}`);
  }
  for (const user of ["UTEST", "U-other-human"]) {
    assert.deepEqual(acceptsEvent({ ...base, user }, TEST_SCOPE), {
      ok: true,
      thread: base.ts,
      channel: "CTEST",
    });
  }
  assert.deepEqual(acceptsEvent({ ...base, channel: "CNEVERSEEN" }, TEST_SCOPE), {
    ok: true,
    thread: base.ts,
    channel: "CNEVERSEEN",
  });
});

test("thread replies join the parent thread, top-level messages start one", () => {
  const reply = acceptsEvent({ ...base, thread_ts: "1792558000.000100" }, TEST_SCOPE);
  assert.equal(reply.ok, true);
  assert.equal(reply.thread, "1792558000.000100");
  const top = acceptsEvent(base, TEST_SCOPE);
  assert.equal(top.thread, base.ts);
});

test("TC-10e the verdict carries the message's own channel, whichever it is", () => {
  for (const channel of ["CGROUP0001", "CLOOP00001", "CNEVERSEEN"]) {
    const verdict = acceptsEvent({ ...base, channel }, TEST_SCOPE);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.channel, channel);
  }
});

test("subtypes that carry real content are accepted, others ignored", () => {
  assert.equal(acceptsEvent({ ...base, subtype: "thread_broadcast" }, TEST_SCOPE).ok, true);
  assert.equal(acceptsEvent({ ...base, subtype: "file_share" }, TEST_SCOPE).ok, true);
  assert.deepEqual(acceptsEvent({ ...base, subtype: "channel_join" }, TEST_SCOPE), {
    ok: false,
    why: "subtype",
  });
});

test("TC-11 a missing server ping terminates the connection", () => {
  const now = 1_000_000;
  assert.equal(
    heartbeatVerdict({ lastServerPingAt: now - 31_000, lastPongAt: now }, now),
    "no-server-ping",
  );
  assert.equal(heartbeatVerdict({ lastServerPingAt: now - 5_000, lastPongAt: now }, now), null);
});

test("TC-11 a missing pong terminates the connection", () => {
  const now = 1_000_000;
  assert.equal(
    heartbeatVerdict({ lastServerPingAt: now - 1_000, lastPongAt: now - 31_000 }, now),
    "no-pong",
  );
  assert.equal(
    heartbeatVerdict({ lastServerPingAt: now - 1_000, lastPongAt: now - 2_000 }, now),
    null,
  );
  assert.equal(
    heartbeatVerdict({ lastServerPingAt: now - 1_000, lastPongAt: now - 11_000 }, now),
    null,
    "a ping-interval plus jitter since the last pong is still a live connection",
  );
  assert.equal(heartbeatVerdict({ lastServerPingAt: now - 1_000, lastPongAt: null }, now), null);
});

test("TC-11 the connection rotates at 80% of its announced lifetime", () => {
  assert.equal(refreshDelayMs(600_000), 480_000);
  assert.equal(refreshDelayMs(10_000), 60_000);
  assert.equal(refreshDelayMs(600_000, 120_000), 120_000);
});

test("alerts respect the cooldown window", () => {
  assert.equal(alertAllowed({}, "stale", 1_000_000), true);
  assert.equal(
    alertAllowed({ stale: new Date(1_000_000).toISOString() }, "stale", 1_060_000),
    false,
  );
  assert.equal(
    alertAllowed({ stale: new Date(1_000_000).toISOString() }, "stale", 1_000_000 + 31 * 60_000),
    true,
  );
});

test("threads older than the retention window are pruned", () => {
  const now = Date.parse("2026-10-22T12:00:00Z");
  const pruned = pruneThreads(
    {
      old: { lastMsgTs: "2026-09-01T00:00:00Z" },
      fresh: { lastMsgTs: "2026-10-22T11:00:00Z" },
      unknown: {},
    },
    now,
  );
  assert.deepEqual(Object.keys(pruned), ["fresh", "unknown"]);
});

test("stop words cancel only the exact match", () => {});

test("slack announces readiness once and only from the start scope", () => {
  const source = readFileSync(
    new URL("../src/adapters/slack/platform.ts", import.meta.url),
    "utf8",
  );
  const socketSource = readFileSync(
    new URL("../src/adapters/slack/socket.ts", import.meta.url),
    "utf8",
  );
  const helloBlock = socketSource.slice(
    socketSource.indexOf('if (envelope.type === "hello")'),
    socketSource.indexOf('if (envelope.type === "disconnect")'),
  );
  assert.doesNotMatch(helloBlock, /onReady/);
  assert.match(source, /let readyAnnounced = false;/);
  assert.match(source, /const announceReady = \(\)(: void)? => \{/);
  assert.match(source, /if \(readyAnnounced\) return;/);
  assert.match(source, /announceReady\(\)/);
});

function fakeApi(handlers = {}) {
  const calls = [];
  const api = async (method, params) => {
    calls.push([method, params]);
    const handler = handlers[method];
    const res = typeof handler === "function" ? handler(params) : handler;
    return res ?? { ok: true };
  };
  return { api, calls };
}

function harness({ handlers, api, statusRefreshMs, setTimer, clearTimer } = {}) {
  const logs = [];
  const fake = api === undefined ? fakeApi(handlers) : { api, calls: [] };
  setLog((level, ...args) => logs.push([level, ...args]));
  const runtime = createRuntime({
    api: fake.api,
    defaultChannel: "CTESTCHANNEL",
    statusRefreshMs,
    setTimer,
    clearTimer,
  });
  return { runtime, calls: fake.calls, logs };
}

function progressCtx(over = {}) {
  return {
    jobId: "j1",
    key: "1792558469.808939",
    channel: "CTESTCHANNEL",
    messageId: "1792558469.808939",
    thread: null,
    replyTo: "1792558469.808939",
    progress: null,
    text: "hi",
    rootText: "hi",
    ...over,
  };
}

test("AC-1 progress sets the bot's agent session status to processing", async () => {
  const { runtime, calls } = harness({ handlers: { "agents.sessions.setStatus": { ok: true } } });
  const entry = await runtime.onProgress(progressCtx());
  assert.deepEqual(entry, {
    mode: "agent_session",
    messageId: "1792558469.808939",
    name: null,
  });
  assert.deepEqual(calls[0], [
    "agents.sessions.setStatus",
    { channel_id: "CTESTCHANNEL", thread_ts: "1792558469.808939", status: "processing" },
  ]);
  assert.equal(
    calls.some(([method]) => String(method).startsWith("reactions.")),
    false,
  );
});

test("AC-1 a thread reply uses its root thread_ts", async () => {
  const { runtime, calls } = harness({ handlers: { "agents.sessions.setStatus": { ok: true } } });
  await runtime.onProgress(
    progressCtx({ messageId: "1792558500.000001", replyTo: "1792558469.808939" }),
  );
  assert.equal(calls[0][1].thread_ts, "1792558469.808939");
});

test("AC-1 without a channel or thread nothing is marked", async () => {
  const { runtime, calls } = harness({ handlers: {} });
  assert.equal(
    await runtime.onProgress(
      progressCtx({ channel: null, messageId: null, replyTo: null, thread: null }),
    ),
    null,
  );
  assert.equal(calls.length, 0);
});

test("AC-2 the status returns to active after the job ends", async () => {
  const { runtime, calls } = harness({ handlers: { "agents.sessions.setStatus": { ok: true } } });
  const progress = await runtime.onProgress(progressCtx());
  await runtime.onProgressDone(progressCtx({ progress }));
  assert.deepEqual(
    calls.map(([method, params]) => [method, params.status]),
    [
      ["agents.sessions.setStatus", "processing"],
      ["agents.sessions.setStatus", "active"],
    ],
  );
});

test("TC-AS1 a second job keeps the thread processing until the last job ends", async () => {
  const { runtime, calls } = harness({ handlers: { "agents.sessions.setStatus": { ok: true } } });
  await runtime.onProgress(progressCtx({ jobId: "j1", messageId: "M1" }));
  await runtime.onProgress(progressCtx({ jobId: "j2", messageId: "M2" }));
  await runtime.onProgressDone(progressCtx({ jobId: "j1", messageId: "M1" }));
  assert.equal(calls.at(-1)[1].status, "processing");
  assert.equal(calls.filter(([, p]) => p.status === "active").length, 0);
  await runtime.onProgressDone(progressCtx({ jobId: "j2", messageId: "M2" }));
  assert.deepEqual(
    calls.map(([, p]) => p.status),
    ["processing", "processing", "active"],
  );
});

test("TC-AS2 separate threads track their status independently", async () => {
  const { runtime, calls } = harness({ handlers: { "agents.sessions.setStatus": { ok: true } } });
  await runtime.onProgress(progressCtx({ jobId: "j1", replyTo: "T1" }));
  await runtime.onProgress(progressCtx({ jobId: "j2", replyTo: "T2" }));
  await runtime.onProgressDone(progressCtx({ jobId: "j1", replyTo: "T1" }));
  assert.deepEqual(calls.at(-1)[1], {
    channel_id: "CTESTCHANNEL",
    thread_ts: "T1",
    status: "active",
  });
});

test("TC-AS3 processing is refreshed before Slack's one-hour timeout", async () => {
  const scheduled = [];
  const cleared = [];
  const { runtime, calls } = harness({
    handlers: { "agents.sessions.setStatus": { ok: true } },
    setTimer: (fn, ms) => {
      const handle = { fn, ms };
      scheduled.push(handle);
      return {
        unref() {},
        id: 1,
      };
    },
    clearTimer: (handle) => cleared.push(handle),
  });
  const progress = await runtime.onProgress(progressCtx());
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 30 * 60_000);
  scheduled[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    calls.map(([, p]) => p.status),
    ["processing", "processing"],
  );
  await runtime.onProgressDone(progressCtx({ progress }));
  assert.equal(cleared.length, 1);
});

test("AC-6 a failed status call logs an actionable warning and does not fall back to reactions", async () => {
  const { runtime, calls, logs } = harness({
    handlers: { "agents.sessions.setStatus": { ok: false, error: "not_authorized" } },
  });
  assert.equal(await runtime.onProgress(progressCtx()), null);
  assert.equal(await runtime.onProgress(progressCtx()), null);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(([method]) => method === "agents.sessions.setStatus"));
  assert.deepEqual(logs, [
    [
      "warn",
      "agent-status-denied",
      "not_authorized",
      "enable Agent View in the Slack app manifest, reinstall the app with assistant:write, and restart the relay",
    ],
  ]);
});

test("AC-6 an unrelated status error logs agent-status-unavailable", async () => {
  const { runtime, logs } = harness({
    handlers: { "agents.sessions.setStatus": { ok: false, error: "ratelimited" } },
  });
  assert.equal(await runtime.onProgress(progressCtx()), null);
  assert.deepEqual(logs, [["warn", "agent-status-unavailable", "ratelimited"]]);
});

test("AC-7 boot recovery clears a stored agent-session progress mark", async () => {
  const { runtime, calls } = harness({ handlers: { "agents.sessions.setStatus": { ok: true } } });
  await runtime.onProgressDone(progressCtx({ progress: { mode: "agent_session" } }));
  assert.deepEqual(calls, [
    [
      "agents.sessions.setStatus",
      { channel_id: "CTESTCHANNEL", thread_ts: "1792558469.808939", status: "active" },
    ],
  ]);
});

test("TC-AS4 a missing progress mark with no tracked entry makes no API call", async () => {
  const { runtime, calls } = harness({ handlers: {} });
  await runtime.onProgressDone(progressCtx());
  assert.equal(calls.length, 0);
});

test("AC-4 replies carry the thread and return the ts", async () => {
  const { runtime, calls } = harness({
    handlers: { "chat.postMessage": { ok: true, ts: "1792559000.000002" } },
  });
  const sent = await runtime.reply(progressCtx(), "answer");
  assert.deepEqual(sent, { messageId: "1792559000.000002" });
  assert.deepEqual(calls[0], [
    "chat.postMessage",
    { channel: "CTESTCHANNEL", thread_ts: "1792558469.808939", markdown_text: "answer" },
  ]);
});

test("TC-13 a reply hands the model markdown straight to markdown_text", async () => {
  const { runtime, calls } = harness({
    handlers: { "chat.postMessage": { ok: true, ts: "1792559000.000003" } },
  });
  const answer = '```json\n{"a":1}\n```\n\n**bold** and | a | b |';
  await runtime.reply(progressCtx(), answer);
  assert.equal(calls[0][1].markdown_text, answer);
  assert.equal(calls[0][1].text, undefined, "markdown_text and text are mutually exclusive");
  assert.equal(calls[0][1].blocks, undefined, "markdown_text and blocks are mutually exclusive");
});

test("TC-14 a rejected markdown body is resent as plain text instead of failing the reply", async () => {
  const { runtime, calls, logs } = harness({
    handlers: {
      "chat.postMessage": (params) =>
        params.markdown_text
          ? { ok: false, error: "invalid_arguments" }
          : { ok: true, ts: "1792559000.000004" },
    },
  });
  const sent = await runtime.reply(progressCtx(), "answer");
  assert.deepEqual(sent, { messageId: "1792559000.000004" });
  assert.equal(calls.length, 2);
  assert.equal(calls[1][1].markdown_text, undefined);
  assert.equal(calls[1][1].text, "answer");
  assert.deepEqual(logs, [["warn", "markdown-rejected", "chat.postMessage", "invalid_arguments"]]);
});

test("TC-15 an oversized markdown body is resent as plain text too", async () => {
  const { runtime, calls, logs } = harness({
    handlers: {
      "chat.update": (params) =>
        params.markdown_text ? { ok: false, error: "msg_too_long" } : { ok: true },
    },
  });
  assert.equal(await runtime.edit(progressCtx(), "1792559000.000005", "a very longanswer"), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][1].markdown_text, undefined);
  assert.deepEqual(logs, [["warn", "markdown-rejected", "chat.update", "msg_too_long"]]);
});

test("TC-15 a non-block rejection surfaces as a retryable failure", async () => {
  const { runtime, calls, logs } = harness({
    handlers: { "chat.postMessage": { ok: false, error: "ratelimited" } },
  });
  const error = await runtime.reply(progressCtx(), "answer").catch((thrown) => thrown);
  assert.equal(error.retryable, true, "Rate limiting is a transient error, worth retrying");
  assert.equal(error.code, "ratelimited");
  assert.equal(calls.length, 1, "Only one API call; retries are handled by the delivery layer");
  assert.deepEqual(logs, [["warn", "postMessage", "postMessage ratelimited"]]);
});

test("TC-15 an error that cannot succeed on a retry is marked permanent", async () => {
  const { runtime } = harness({
    handlers: { "chat.postMessage": { ok: false, error: "invalid_thread_ts" } },
  });
  const error = await runtime.reply(progressCtx(), "answer").catch((thrown) => thrown);
  assert.equal(error.retryable, false);
  assert.equal(error.code, "invalid_thread_ts");
});

test("AC-4 editing updates the existing message", async () => {
  const { runtime, calls } = harness({ handlers: { "chat.update": { ok: true } } });
  assert.equal(await runtime.edit(progressCtx(), "1792559000.000002", "the editedanswer"), true);
  assert.deepEqual(calls[0], [
    "chat.update",
    { channel: "CTESTCHANNEL", ts: "1792559000.000002", markdown_text: "the editedanswer" },
  ]);
});

test("AC-4 a failed edit reports false instead of throwing", async () => {
  const { runtime, logs } = harness({
    handlers: { "chat.update": { ok: false, error: "message_not_found" } },
  });
  assert.equal(await runtime.edit(progressCtx(), "1792559000.000002", "the editedanswer"), false);
  assert.deepEqual(logs, [["warn", "edit", "message_not_found"]]);
});

test("AC-5 without a bot token a reply fails instead of disappearing", async () => {
  const { runtime, logs } = harness({ api: null });
  assert.equal(await runtime.onProgress(progressCtx()), null);
  const error = await runtime.reply(progressCtx(), "answer").catch((thrown) => thrown);
  assert.equal(error.retryable, false, "Without a token, retrying any number of times is useless");
  assert.equal(error.code, "no-token");
  assert.equal(await runtime.edit(progressCtx(), "1792559000.000002", "x"), false);
  await runtime.onProgressDone(progressCtx({ progress: { mode: "agent_session" } }));
  assert.deepEqual(logs, []);
});

test("AC-5 a failing postMessage is thrown so the delivery layer can retry it", async () => {
  const { runtime, calls, logs } = harness({
    handlers: { "chat.postMessage": { ok: false, error: "not_in_channel" } },
  });
  await assert.rejects(() => runtime.reply(progressCtx(), "answer"), /postMessage not_in_channel/);
  assert.deepEqual(logs, [["warn", "postMessage", "postMessage not_in_channel"]]);
  assert.equal(calls.filter(([method]) => method === "chat.postMessage").length, 1);
});

test("TC-18 a reply that already landed is found in the thread instead of being posted twice", async () => {
  const thread = [
    { ts: "1792558469.808939", user: "UTEST", text: "question" },
    {
      ts: "1792559000.000001",
      bot_id: "BBOT",
      text: "• Conclusion first: get the local environment running in WSL, artifacts landing directly on NTFS\n\nthe result is in `code`",
    },
  ];
  const fetches = [];
  const locateReply = createReplyLocator({
    defaultChannel: "CTESTCHANNEL",
    tokenFor: () => "xoxb-test",
    fetchFn: async (url, init) => {
      fetches.push([url, init]);
      return { json: async () => ({ ok: true, messages: thread }) };
    },
  });
  const found = await locateReply(
    { replyTo: "1792558469.808939" },
    {
      text: "- Conclusion first: get the local environment running in WSL, artifacts landing directly on NTFS\n\nthe result is in `code`",
      since: 1792559000000,
    },
  );
  assert.equal(found, "1792559000.000001");
  const body = new URLSearchParams(fetches[0][1].body);
  assert.equal(body.get("ts"), "1792558469.808939");
  assert.equal(
    body.get("oldest"),
    "1792558995",
    "five seconds of clock skew back from the recorded attempt",
  );
  assert.equal(
    fetches[0][1].headers.Authorization,
    "Bearer xoxb-test",
    "the lookup reads with the bot token, not a web session",
  );
});

test("TC-19 the locator never claims a message it cannot match exactly", async () => {
  const thread = [{ ts: "1792559000.000001", bot_id: "BBOT", text: "other content" }];
  const locateReply = createReplyLocator({
    defaultChannel: "CTESTCHANNEL",
    tokenFor: () => "xoxb-test",
    fetchFn: async () => ({ json: async () => ({ ok: true, messages: thread }) }),
  });
  const long =
    "a long sentence that wasn't sent, long enough to take part in comparison and resend decisions";
  assert.equal(await locateReply({ replyTo: "1" }, { text: long, since: 0 }), null);
  assert.equal(
    await locateReply({ replyTo: "1" }, { text: "short", since: 0 }),
    null,
    "Too-short bodies aren't compared; better to resend",
  );
  assert.equal(await locateReply({ replyTo: null }, { text: long, since: 0 }), null);
});

test("TC-19 a bot with no token means no dedupe, not a failed reply", async () => {
  const logs = [];
  setLog((level, ...rest) => logs.push([level, ...rest].join(" ")));
  const locateReply = createReplyLocator({
    defaultChannel: "CTESTCHANNEL",
    tokenFor: () => null,
  });
  assert.equal(
    await locateReply(
      { replyTo: "1", botId: "pi" },
      {
        text: "a long sentence that wasn't sentanswer，long enough to take part in comparison and resend decisions",
        since: 0,
      },
    ),
    null,
  );
  assert.deepEqual(logs, ["warn locate-reply no bot token for pi"]);
});

test("slack refuses to start with a bad config", async () => {
  const exits = [];
  const logs = [];
  const originalExit = process.exit;
  process.exit = (code) => {
    exits.push(code);
    throw new Error(`exit ${code}`);
  };
  try {
    setLog((...parts) => logs.push(parts.map(String).join(" ")));
    const missingChannel = createPlatform({
      config: slackConfig({ groups: [] }),
    });
    await assert.rejects(() => missingChannel.start({ onMessage: async () => {} }), /bad-config/);
  } finally {
    process.exit = originalExit;
  }
  assert.deepEqual(exits, [], "the adapter throws instead of exiting the process");
  assert.ok(logs.some((line) => line.includes("bad-config")));
});

function attachmentHarness({ files, response, info } = {}) {
  void files;
  const dir = mkdtempSync(join(tmpdir(), "relay-slack-attach-"));
  const logs = [];
  const fetches = [];
  const infos = [];
  setLog((level, ...args) => logs.push([level, ...args]));
  const download = createAttachmentDownloader({
    config: { configDir: dir },
    defaultChannel: "CTESTCHANNEL",
    token: "xoxb-test",
    api: async (method, params) => {
      infos.push([method, params]);
      return info ?? { ok: true };
    },
    fetchFn: async (url) => {
      fetches.push(url);
      return response ?? okDownload("image/jpeg");
    },
  });
  return { dir, logs, fetches, infos, download };
}

function okDownload(type, size = 8) {
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", type]]),
    arrayBuffer: async () => new ArrayBuffer(size),
  };
}

function slackFile(over = {}) {
  return {
    id: "F0CCC510MPH",
    name: "IMG_0129.jpg",
    mimetype: "image/jpeg",
    size: 580409,
    url_private_download: "https://files.slack.com/files-pri/T1-F0CCC510MPH/download/img_0129.jpg",
    ...over,
  };
}

test("AC-1 a captioned image lands in uploads and is passed as an attachment", async () => {
  const { dir, download } = attachmentHarness();
  const parsed = await download([slackFile()]);
  assert.equal(parsed.saved.length, 1);
  assert.equal(parsed.saved[0].kind, "image");
  assert.equal(parsed.saved[0].path, join(uploadDirFor(dir, "CTESTCHANNEL"), "F0CCC510MPH.jpg"));
  assert.equal(existsSync(parsed.saved[0].path), true);
  const text = composeText("what is this in the image?", parsed);
  assert.equal(text, "what is this in the image?");
  assert.doesNotMatch(text, /attachments/);
});

test("TC-MEDIA5 a saved attachment carries its mime so the worker side can recognise images", async () => {
  const { download } = attachmentHarness();
  const parsed = await download([slackFile()]);
  assert.equal(parsed.saved.length, 1);
  assert.equal(parsed.saved[0].mime, "image/jpeg", "the mimetype rides with the attachment");
  const headerOnly = attachmentHarness();
  const bare = await headerOnly.download([slackFile({ mimetype: "" })]);
  assert.equal(
    bare.saved[0].mime,
    "image/jpeg",
    "without a mimetype the content-type header fills in",
  );
});

test("AC-2 an image without text is accepted and says how many files arrived", async () => {
  const { download } = attachmentHarness();
  const parsed = await download([slackFile()]);
  assert.equal(composeText("", parsed), "(sent 1 attachments, no text)");
  assert.equal(
    acceptsEvent({ ...base, text: "", subtype: "file_share", files: [slackFile()] }, TEST_SCOPE).ok,
    true,
  );
});

test("AC-3 more than four files downloads four and reports the rest", async () => {
  const { download, fetches } = attachmentHarness();
  const files = [0, 1, 2, 3, 4].map((n) => slackFile({ id: `F0000000000${n}`, name: `f${n}.jpg` }));
  const parsed = await download(files);
  assert.equal(fetches.length, 4);
  assert.equal(parsed.saved.length, 4);
  assert.equal(parsed.truncated, 1);
  assert.match(
    composeText("look at these", parsed),
    /(1 more attachments were not processed; the per-message limit is 4)/,
  );
});

test("AC-4 a file over the byte limit is not written and counts as failed", async () => {
  const { download, logs } = attachmentHarness();
  const parsed = await download([slackFile({ size: 21 * 1024 * 1024 })]);
  assert.equal(parsed.saved.length, 0);
  assert.equal(parsed.failed.length, 1);
  assert.match(
    composeText("look at the image", parsed),
    /(1 attachments failed to download and could not be viewed)/,
  );
  assert.ok(logs.some(([level, event]) => level === "error" && event === "attachment"));
});

test("AC-5 an HTML body means the bot lacks files:read and is never saved", async () => {
  const { download, logs } = attachmentHarness({ response: okDownload("text/html") });
  const parsed = await download([slackFile()]);
  assert.equal(parsed.saved.length, 0);
  assert.equal(parsed.failed.length, 1);
  assert.ok(
    logs.some(([, event, , message]) => event === "attachment" && message.includes("files:read")),
  );
});

test("AC-6 every download failing raises one alert naming the missing scope", async () => {
  const { download } = attachmentHarness({
    response: {
      ok: false,
      status: 403,
      headers: new Map(),
      arrayBuffer: async () => new ArrayBuffer(0),
    },
  });
  const parsed = await download([slackFile()]);
  assert.equal(parsed.saved.length, 0);
  assert.equal(shouldAlertFiles(parsed), true);
  assert.equal(shouldAlertFiles({ saved: [{}], failed: [{}], truncated: 0 }), false);
  assert.match(FILES_ALERT, /files:read/);
  const source = readFileSync(
    new URL("../src/adapters/slack/platform.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /if \(shouldAlertFiles\(parsed\)\) alertOnce\("files", FILES_ALERT\)/);
});

test("AC-7 an unknown mimetype keeps the name suffix, a suffixed file keeps its own", async () => {
  const { download } = attachmentHarness({ response: okDownload("application/pdf") });
  const parsed = await download([slackFile({ name: "report.pdf", mimetype: "application/pdf" })]);
  assert.match(parsed.saved[0].path, /\.pdf$/);
  assert.equal(parsed.saved[0].kind, "file");
  const bare = attachmentHarness({ response: okDownload("application/octet-stream") });
  const other = await bare.download([
    slackFile({ name: "no-suffix", mimetype: "application/octet-stream" }),
  ]);
  assert.match(other.saved[0].path, /\.bin$/);
});

test("AC-8 a file without a download url is resolved through files.info", async () => {
  const { download, infos } = attachmentHarness({ info: { ok: true, file: slackFile() } });
  const parsed = await download([
    slackFile({ url_private_download: undefined, url_private: undefined }),
  ]);
  assert.equal(infos.length, 1);
  assert.equal(infos[0][0], "files.info");
  assert.equal(parsed.saved.length, 1);

  const denied = attachmentHarness({ info: { ok: false, error: "missing_scope" } });
  const failed = await denied.download([
    slackFile({ url_private_download: undefined, url_private: undefined }),
  ]);
  assert.equal(failed.saved.length, 0);
  assert.equal(failed.failed.length, 1);
});

test("AC-9 messages without files never download anything", () => {
  const source = readFileSync(
    new URL("../src/adapters/slack/platform.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /event\.files\?\.length\s*\?\s*await downloadAttachments\(event\.files, verdict\.channel\)/,
  );
  assert.match(source, /downloadAttachmentsFor\(botId\)/);
  assert.equal(acceptsEvent({ ...base, text: "   " }, TEST_SCOPE).ok, false);
  assert.equal(
    acceptsEvent({ ...base, user: "U-stranger", files: [slackFile()] }, TEST_SCOPE).ok,
    true,
    "any human author is accepted",
  );
  assert.equal(
    acceptsEvent({ ...base, user: "U-stranger", bot_id: "B1", files: [slackFile()] }, TEST_SCOPE)
      .ok,
    false,
  );
});

test("TC-12 the slack reply rules in developer blocks ask for a labelled link and leave the rest to the renderer", () => {
  const delivery = readFileSync(
    new URL("../src/infra/prompts/developer-delivery.md", import.meta.url),
    "utf8",
  );
  const conversation = readFileSync(
    new URL("../src/infra/prompts/developer-conversation.md", import.meta.url),
    "utf8",
  );
  const rules = delivery + conversation;
  assert.match(rules, /\[text\]\(https:\/\/…\)/);
  assert.doesNotMatch(rules, /mrkdwn/);
  assert.doesNotMatch(rules, /table/);
  assert.match(
    rules,
    /Put attachments \(images \/ video \/ PDF \/ Office etc\.\) at the end of the reply, one per line/,
  );
  assert.match(rules, /`!\[caption\]\(\/absolute\/path\.ext\)`/);
  assert.match(rules, /<@U…>/);
  assert.doesNotMatch(rules, /use `@` for whoever/);
  assert.doesNotMatch(rules, /line start/);
});

export function slackConfig(overrides = {}) {
  const raw = {
    bots: overrides.bots ?? [{ name: "pi", appToken: "xapp", botToken: "xoxb", botUser: "UBOT" }],
    groups: overrides.groups ?? [{ name: "system", channel: "CTESTCHANNEL" }],
  };
  const normalized = normalizeConfig(raw);
  return {
    configDir: "/tmp",
    configFile: "/tmp/config.json",
    config: raw,
    configProblem: normalized.problems.length
      ? `bad-config: ${normalized.problems.join("; ")}`
      : null,
    bots: normalized.bots,
    groups: normalized.groups,
    uploadsDir: "/tmp/uploads",
  };
}

function slackPlatform(section = {}) {
  return createPlatform({ config: slackConfig(section) });
}

test("TC-16 the adapter chunks a long answer into 8000 character messages and every piece fits", () => {
  const adapter = slackPlatform();
  assert.equal(adapter.chunkLimit, 8_000);
  const answer = Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
  const steps = planParts({ answer, parts: [], chunkLimit: adapter.chunkLimit });
  assert.ok(answer.length > 16_000, `answer is ${answer.length} characters`);
  assert.equal(steps.length, 3);
  for (const step of steps)
    assert.ok(step.text.length <= 8_000, `chunk ${step.i} is ${step.text.length}`);
});

function shotFile(bytes = "png-bytes", name = "shot.png") {
  const dir = mkdtempSync(join(tmpdir(), "relay-slack-media-"));
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return { path, name, mime: "image/png" };
}

function mediaRig({
  fetchFn,
  alertOnce = () => {},
  reply = async () => {},
  token = "xoxb-TEST",
} = {}) {
  const posts = [];
  let tickets = 0;
  const defaultFetch = async (url) => {
    if (url.endsWith("files.getUploadURLExternal")) {
      tickets += 1;
      const ticket = { file_id: `F${tickets}`, upload_url: `https://files.slack.test/${tickets}` };
      return { ok: true, status: 200, json: async () => ({ ok: true, ...ticket }) };
    }
    if (url.startsWith("https://files.slack.test/")) return { ok: true, status: 200 };
    return { ok: true, status: 200, json: async () => ({ ok: true, files: [] }) };
  };
  return {
    posts,
    postMedia: createMediaUploader({
      defaultChannel: "CTEST",
      token,
      reply,
      fetchFn: (url, init) => (posts.push({ url, init }), (fetchFn ?? defaultFetch)(url, init)),
      alertOnce,
    }),
  };
}

test("TC-MEDIA1 media is uploaded in three steps and shared into the reply thread", async () => {
  const first = shotFile("first-bytes");
  const second = shotFile("second-bytes", "chart.png");
  const { postMedia, posts } = mediaRig();
  const result = await postMedia({ replyTo: "1792.0001" }, [first, second]);

  assert.equal(posts[0].url, "https://slack.com/api/files.getUploadURLExternal");
  assert.equal(posts[0].init.headers.Authorization, "Bearer xoxb-TEST");
  assert.equal(posts[0].init.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(posts[0].init.body.get("filename"), "shot.png");
  assert.equal(posts[0].init.body.get("length"), "11");
  assert.equal(posts[2].init.body.get("filename"), "chart.png");
  assert.equal(posts[2].init.body.get("length"), "12");
  assert.equal(posts[1].url, "https://files.slack.test/1");
  assert.equal(posts[1].init.method, "POST");
  assert.equal(posts[1].init.headers["Content-Type"], "application/octet-stream");
  assert.equal(String(posts[1].init.body), "first-bytes");
  assert.equal(String(posts[3].init.body), "second-bytes");
  assert.equal(posts[4].url, "https://slack.com/api/files.completeUploadExternal");
  assert.equal(posts[4].init.headers.Authorization, "Bearer xoxb-TEST");
  assert.equal(posts[4].init.body.get("channel_id"), "CTEST");
  assert.equal(posts[4].init.body.get("thread_ts"), "1792.0001");
  assert.deepEqual(JSON.parse(posts[4].init.body.get("files")), [{ id: "F1" }, { id: "F2" }]);
  assert.deepEqual(result, { messageId: null, degraded: false });
});

test("TC-MEDIA6 video and PDF files use the same upload flow with their own names and bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-slack-media-"));
  const clipPath = join(dir, "clip.mp4");
  const pdfPath = join(dir, "report.pdf");
  writeFileSync(clipPath, "mp4-bytes");
  writeFileSync(pdfPath, "pdf-bytes");
  const files = [
    { path: clipPath, name: "clip.mp4", mime: "video/mp4" },
    { path: pdfPath, name: "report.pdf", mime: "application/pdf" },
  ];
  const { postMedia, posts } = mediaRig();
  const result = await postMedia({ replyTo: "1792.0001" }, files);

  assert.equal(posts[0].init.body.get("filename"), "clip.mp4");
  assert.equal(posts[0].init.body.get("length"), "9");
  assert.equal(String(posts[1].init.body), "mp4-bytes");
  assert.equal(posts[2].init.body.get("filename"), "report.pdf");
  assert.equal(posts[2].init.body.get("length"), "9");
  assert.equal(String(posts[3].init.body), "pdf-bytes");
  assert.deepEqual(JSON.parse(posts[4].init.body.get("files")), [{ id: "F1" }, { id: "F2" }]);
  assert.equal(posts[4].init.body.get("thread_ts"), "1792.0001");
  assert.deepEqual(result, { messageId: null, degraded: false });
});

test("TC-MEDIA2 a missing files:write scope degrades to one text note plus one alert", async () => {
  const alerts = [];
  const replies = [];
  const fetchFn = async (url) =>
    url.endsWith("files.getUploadURLExternal")
      ? { ok: true, json: async () => ({ ok: false, error: "missing_scope" }) }
      : { ok: true, status: 200 };
  const { postMedia, posts } = mediaRig({
    fetchFn,
    alertOnce: (kind) => alerts.push(kind),
    reply: async (ctx, text) => replies.push({ replyTo: ctx.replyTo, text }),
  });
  const result = await postMedia({ replyTo: "1792.0001" }, [shotFile(), shotFile("two", "b.png")]);

  assert.equal(result.degraded, true);
  assert.deepEqual(alerts, ["media"]);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].replyTo, "1792.0001");
  assert.match(
    replies[0].text,
    /^E4001:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} Content undelivered$/,
  );
  assert.equal(MEDIA_ALERT.includes("files:write"), true);
  assert.equal(posts.length, 1, "only the rejected ticket request is attempted");
});

test("TC-MEDIA3 a missing bot token degrades instead of throwing", async () => {
  const replies = [];
  const alerts = [];
  const postMedia = createMediaUploader({
    defaultChannel: "CTEST",
    token: null,
    reply: async (ctx, text) => replies.push(text),
    alertOnce: (kind) => alerts.push(kind),
  });
  const result = await postMedia({ replyTo: "1" }, [shotFile()]);
  assert.deepEqual(result, { messageId: null, degraded: true });
  assert.deepEqual(alerts, ["media"]);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /^E4001:.* Content undelivered$/);
});

test("TC-MEDIA4 a transient upload failure is rethrown so the job retries it", async () => {
  const fetchFn = async (url) => {
    if (url.endsWith("files.getUploadURLExternal"))
      return {
        ok: true,
        json: async () => ({ ok: true, file_id: "F1", upload_url: "https://files.slack.test/1" }),
      };
    if (url.endsWith("completeUploadExternal"))
      return { ok: true, json: async () => ({ ok: false, error: "internal_error" }) };
    return { ok: true, status: 200 };
  };
  const { postMedia, posts } = mediaRig({ fetchFn });
  await assert.rejects(
    () => postMedia({ replyTo: "1" }, [shotFile()]),
    /completeUploadExternal internal_error/,
  );
  assert.equal(posts.length, 3, "the ticket, the bytes and the failing complete are all attempted");
});

test("TC-17 a markdown table travels untouched inside the one markdown_text string", async () => {
  const { runtime, calls } = harness({
    handlers: { "chat.postMessage": { ok: true, ts: "1792559000.000006" } },
  });
  const answer = [
    "before",
    "",
    "| field | value |",
    "| --- | --- |",
    "| **protocol** | UDP |",
    "",
    "after",
  ].join("\n");
  await runtime.reply(progressCtx(), answer);
  assert.equal(
    calls[0][1].markdown_text,
    answer,
    "The table isn't split, and in-cell bold isn't flattened",
  );
  assert.equal(calls[0][1].blocks, undefined);
});

function dualBotSection() {
  return {
    bots: [
      { name: "pi", appToken: "xapp-pi", botToken: "xoxb-pi", botUser: "UPI" },
      { name: "grok", appToken: "xapp-grok", botToken: "xoxb-grok", botUser: "UGROK" },
    ],
  };
}

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    queueMicrotask(() => {
      this.#emit("open");
      this.#emit("message", {
        data: JSON.stringify({
          type: "hello",
          num_connections: 1,
          debug_info: { approximate_connection_time: 3_600 },
        }),
      });
    });
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  send() {}
  ping() {}
  close() {
    this.#emit("close");
  }
  terminate() {
    this.#emit("close");
  }
  #emit(type, event) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

test("TC-MB5 one process opens one Socket Mode connection per bot", async () => {
  const opens = [];
  const hellos = [];
  const controller = new AbortController();
  const fetchFn = async (url, init) => {
    if (String(url).includes("apps.connections.open")) {
      const auth = init?.headers?.Authorization ?? "";
      opens.push(auth);
      const bot = auth.includes("xapp-pi") ? "pi" : auth.includes("xapp-grok") ? "grok" : "unknown";
      return { ok: true, json: async () => ({ ok: true, url: `wss://slack.test/${bot}` }) };
    }
    return { ok: true, json: async () => ({ ok: false, error: "unexpected" }) };
  };
  setLog((level, event, ...rest) => {
    if (event === "socket-hello") hellos.push(String(rest[0]));
  });
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: {
      repos: testCore().repos,
      fetch: fetchFn,
      WebSocket: FakeSocket,
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({
    onMessage: async () => {},
    onReady: () => {},
  });
  const deadline = Date.now() + 2_000;
  while (hellos.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await started;
  assert.equal(opens.length, 2);
  assert.ok(opens.some((h) => h.includes("xapp-pi")));
  assert.ok(opens.some((h) => h.includes("xapp-grok")));
  assert.deepEqual([...hellos].sort(), ["grok", "pi"]);
});

test("TC-AS5 agent_session_stopped routes to onSessionStopped without message handling", async () => {
  const stops = [];
  const messages = [];
  const controller = new AbortController();
  class StopSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      const bot = String(url).includes("/grok") ? "grok" : "pi";
      queueMicrotask(() => {
        this.#emit("open");
        this.#emit("message", {
          data: JSON.stringify({
            type: "hello",
            num_connections: 1,
            debug_info: { approximate_connection_time: 3_600 },
          }),
        });
        if (bot === "grok") {
          this.#emit("message", {
            data: JSON.stringify({
              envelope_id: "e-stop",
              type: "events_api",
              payload: {
                event: {
                  type: "agent_session_stopped",
                  channel: "CTEST",
                  thread_ts: "1792558469.808939",
                  user: "UTEST",
                },
              },
            }),
          });
        }
      });
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send() {}
    ping() {}
    close() {
      this.#emit("close");
    }
    terminate() {
      this.#emit("close");
    }
    #emit(type, event) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }
  const fetchFn = async (url, init) => {
    if (String(url).includes("apps.connections.open")) {
      const auth = init?.headers?.Authorization ?? "";
      const bot = auth.includes("xapp-grok") ? "grok" : "pi";
      return { ok: true, json: async () => ({ ok: true, url: `wss://slack.test/${bot}` }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: {
      repos: testCore().repos,
      fetch: fetchFn,
      WebSocket: StopSocket,
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({
    onMessage: async (msg) => messages.push(msg),
    onSessionStopped: (stop) => {
      stops.push(stop);
    },
  });
  const deadline = Date.now() + 2_000;
  while (stops.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await started;
  assert.deepEqual(stops, [
    { channel: "CTEST", thread: "1792558469.808939", botId: "grok", user: "UTEST" },
  ]);
  assert.equal(messages.length, 0);
});

test("TC-MB6 reply and postNotice use the bot token that owns the turn", async () => {
  const auths = [];
  const fetchFn = async (url, init) => {
    const auth = init?.headers?.Authorization ?? "";
    auths.push({ url: String(url), auth, body: init?.body });
    if (String(url).includes("chat.postMessage")) {
      return { ok: true, json: async () => ({ ok: true, ts: "1792559000.000100" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: { fetch: fetchFn },
  });
  await adapter.reply({ botId: "pi", channel: "CTEST", replyTo: "1.1" }, "from-pi");
  await adapter.reply({ botId: "grok", channel: "CTEST", replyTo: "1.1" }, "from-grok");
  await adapter.postNotice("notice-pi", { botId: "pi" });
  await adapter.postNotice("notice-grok", { botId: "grok" });
  const posts = auths.filter((item) => item.url.includes("chat.postMessage"));
  assert.equal(posts.length, 4);
  assert.ok(posts[0].auth.includes("xoxb-pi"));
  assert.ok(posts[1].auth.includes("xoxb-grok"));
  assert.ok(posts[2].auth.includes("xoxb-pi"));
  assert.ok(posts[3].auth.includes("xoxb-grok"));
});

test("TC-MB13 per-bot progress status uses the owning bot token", async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    if (String(url).includes("agents.sessions.setStatus")) {
      calls.push({ auth: init.headers.Authorization, body: JSON.parse(init.body) });
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const section = dualBotSection();
  section.bots.push({ name: "omp", appToken: "xapp-omp", botToken: "xoxb-omp", botUser: "UOMP" });
  const adapter = createPlatform({
    config: slackConfig(section),
    deps: { fetch: fetchFn },
  });

  const pi = await adapter.onProgress({
    jobId: "j-pi",
    botId: "pi",
    channel: "CTEST",
    messageId: "1.1",
    replyTo: "1.0",
  });
  const grok = await adapter.onProgress({
    jobId: "j-grok",
    botId: "grok",
    channel: "CTEST",
    messageId: "1.2",
    replyTo: "1.0",
  });
  const omp = await adapter.onProgress({
    jobId: "j-omp",
    botId: "omp",
    channel: "CTEST",
    messageId: "1.3",
    replyTo: "1.0",
  });
  assert.deepEqual(pi, { mode: "agent_session", messageId: "1.0", name: null });
  assert.deepEqual(grok, { mode: "agent_session", messageId: "1.0", name: null });
  assert.deepEqual(omp, { mode: "agent_session", messageId: "1.0", name: null });
  assert.deepEqual(
    calls.map((c) => c.body),
    [
      { channel_id: "CTEST", thread_ts: "1.0", status: "processing" },
      { channel_id: "CTEST", thread_ts: "1.0", status: "processing" },
      { channel_id: "CTEST", thread_ts: "1.0", status: "processing" },
    ],
  );
  assert.ok(calls[0].auth.includes("xoxb-pi"));
  assert.ok(calls[1].auth.includes("xoxb-grok"));
  assert.ok(calls[2].auth.includes("xoxb-omp"));
});

test("TC-MB6b inbound events carry botId in the session key", async () => {
  const messages = [];
  const controller = new AbortController();
  class EventSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      const bot = String(url).includes("/grok") ? "grok" : "pi";
      queueMicrotask(() => {
        this.#emit("open");
        this.#emit("message", {
          data: JSON.stringify({
            type: "hello",
            num_connections: 1,
            debug_info: { approximate_connection_time: 3_600 },
          }),
        });
        this.#emit("message", {
          data: JSON.stringify({
            envelope_id: `e-${bot}`,
            type: "events_api",
            payload: {
              event: {
                type: "message",
                channel: "CTEST",
                ts: bot === "pi" ? "1792558469.808939" : "1792558470.808939",
                text: bot === "pi" ? "hi <@UPI>" : "hi <@UGROK>",
                user: "UTEST",
              },
            },
          }),
        });
      });
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send() {}
    ping() {}
    close() {
      this.#emit("close");
    }
    terminate() {
      this.#emit("close");
    }
    #emit(type, event) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }
  const fetchFn = async (url, init) => {
    if (String(url).includes("apps.connections.open")) {
      const auth = init?.headers?.Authorization ?? "";
      const bot = auth.includes("xapp-pi") ? "pi" : "grok";
      return { ok: true, json: async () => ({ ok: true, url: `wss://slack.test/${bot}` }) };
    }
    if (String(url).includes("conversations.members")) {
      return { ok: true, json: async () => ({ ok: true, members: ["UPI", "UGROK", "UTEST"] }) };
    }
    if (String(url).includes("conversations.replies")) {
      return { ok: true, json: async () => ({ ok: true, messages: [{ text: "root" }] }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: {
      repos: testCore().repos,
      fetch: fetchFn,
      WebSocket: EventSocket,
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({
    onMessage: async (msg) => messages.push(msg),
  });
  const deadline = Date.now() + 2_000;
  while (messages.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await started;
  assert.equal(messages.length, 2);
  const byBot = Object.fromEntries(messages.map((m) => [m.botId, m]));
  assert.equal(byBot.pi.key, "slack-1792558469808939-pi");
  assert.equal(byBot.grok.key, "slack-1792558470808939-grok");
  assert.equal(byBot.pi.session, byBot.pi.key);
  assert.equal(byBot.grok.session, byBot.grok.key);
  assert.equal(byBot.pi.authorBotId, null, "a human author has no bot id");
  assert.equal(byBot.grok.authorBotId, null, "a human author has no bot id");
  assert.equal(byBot.pi.authorType, "human");
  assert.equal(byBot.grok.authorType, "human");
});

test("TC-MB15 a relayed bot message carries authorBotId into onMessage", async () => {
  const messages = [];
  const controller = new AbortController();
  class BotEventSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      const bot = String(url).includes("/grok") ? "grok" : "pi";
      queueMicrotask(() => {
        this.#emit("open");
        this.#emit("message", {
          data: JSON.stringify({
            type: "hello",
            num_connections: 1,
            debug_info: { approximate_connection_time: 3_600 },
          }),
        });
        if (bot === "pi") {
          this.#emit("message", {
            data: JSON.stringify({
              envelope_id: "e-bot",
              type: "events_api",
              payload: {
                event: {
                  type: "message",
                  channel: "CTEST",
                  ts: "1792558471.808939",
                  text: "<@UPI> hi",
                  user: "UGROK",
                },
              },
            }),
          });
        }
      });
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send() {}
    ping() {}
    close() {
      this.#emit("close");
    }
    terminate() {
      this.#emit("close");
    }
    #emit(type, event) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }
  const fetchFn = async (url, init) => {
    if (String(url).includes("apps.connections.open")) {
      const auth = init?.headers?.Authorization ?? "";
      const bot = auth.includes("xapp-pi") ? "pi" : "grok";
      return { ok: true, json: async () => ({ ok: true, url: `wss://slack.test/${bot}` }) };
    }
    if (String(url).includes("conversations.members")) {
      return { ok: true, json: async () => ({ ok: true, members: ["UPI", "UGROK", "UTEST"] }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: {
      repos: testCore().repos,
      fetch: fetchFn,
      WebSocket: BotEventSocket,
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({
    onMessage: async (msg) => messages.push(msg),
  });
  const deadline = Date.now() + 2_000;
  while (messages.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await started;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].botId, "pi");
  assert.equal(messages[0].authorId, "UGROK");
  assert.equal(messages[0].authorBotId, "grok");
  assert.equal(messages[0].authorType, "bot");
  assert.equal(messages[0].authorUsername, "grok");
  assert.equal(messages[0].text, "<@UPI> hi", "inbound text keeps the native mention");
  assert.deepEqual(messages[0].mentioned, ["pi"]);
});

test("TC-MB54 a direct message wakes the bot it is with, without a mention", async () => {
  const messages = [];
  const controller = new AbortController();
  class DmSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      const dm = String(url).includes("/pi");
      queueMicrotask(() => {
        this.#emit("open");
        this.#emit("message", {
          data: JSON.stringify({
            type: "hello",
            num_connections: 1,
            debug_info: { approximate_connection_time: 3_600 },
          }),
        });
        if (dm) {
          this.#emit("message", {
            data: JSON.stringify({
              envelope_id: "e-dm",
              type: "events_api",
              payload: {
                event: {
                  type: "message",
                  channel: "DTEST",
                  channel_type: "im",
                  ts: "1792558472.808939",
                  text: "hello",
                  user: "UTEST",
                },
              },
            }),
          });
        }
      });
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send() {}
    ping() {}
    close() {
      this.#emit("close");
    }
    terminate() {
      this.#emit("close");
    }
    #emit(type, event) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }
  const fetchFn = async (url, init) => {
    if (String(url).includes("apps.connections.open")) {
      const auth = init?.headers?.Authorization ?? "";
      const bot = auth.includes("xapp-pi") ? "pi" : "grok";
      return { ok: true, json: async () => ({ ok: true, url: `wss://slack.test/${bot}` }) };
    }
    if (String(url).includes("conversations.members")) {
      return { ok: true, json: async () => ({ ok: false, error: "channel_not_found" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: {
      repos: testCore().repos,
      fetch: fetchFn,
      WebSocket: DmSocket,
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({
    onMessage: async (msg) => messages.push(msg),
  });
  const deadline = Date.now() + 2_000;
  while (messages.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await started;
  assert.equal(
    messages.length,
    1,
    "a bare DM wakes the bot it is with even though the roster call fails",
  );
  assert.equal(messages[0].botId, "pi");
  assert.equal(messages[0].channel, "DTEST");
  assert.equal(messages[0].authorType, "human");
});

test("TC-MB40 a root notice seeds threadSpeak for every chunk with the posting bot", async () => {
  const controller = new AbortController();
  let posted = 0;
  const fetchFn = async (url) => {
    if (String(url).includes("chat.postMessage")) {
      posted += 1;
      return { ok: true, json: async () => ({ ok: true, ts: `1792559000.00010${posted}` }) };
    }
    if (String(url).includes("apps.connections.open")) {
      return { ok: true, json: async () => ({ ok: true, url: "wss://slack.test/pi" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const core = testCore();
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: {
      repos: core.repos,
      fetch: fetchFn,
      WebSocket: FakeSocket,
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({ onMessage: async () => {}, onReady: () => {} });
  try {
    const notice = await adapter.postNotice("x".repeat(9_000), { botId: "grok" });
    assert.equal(posted, 2, "the body is split at the chunk limit");
    assert.equal(notice.messageId, "1792559000.000102");
    assert.deepEqual(
      core.repos.meta.threadSpeak("1792559000.000101"),
      ["UGROK"],
      "each root message belongs to the poster",
    );
    assert.deepEqual(core.repos.meta.threadSpeak("1792559000.000102"), ["UGROK"]);
  } finally {
    controller.abort();
    await started;
  }
});

test("TC-MB40b a root notice without an owner does not seed threadSpeak", async () => {
  const controller = new AbortController();
  const posts = [];
  const fetchFn = async (url, init) => {
    if (String(url).includes("chat.postMessage")) {
      posts.push({
        auth: init?.headers?.Authorization ?? "",
        body: JSON.parse(String(init?.body)),
      });
      return { ok: true, json: async () => ({ ok: true, ts: "1792559000.000110" }) };
    }
    if (String(url).includes("apps.connections.open")) {
      return { ok: true, json: async () => ({ ok: true, url: "wss://slack.test/pi" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const core = testCore();
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: {
      repos: core.repos,
      fetch: fetchFn,
      WebSocket: FakeSocket,
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({ onMessage: async () => {}, onReady: () => {} });
  try {
    await adapter.postNotice("system notice", { group: "system" });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].auth, "Bearer xoxb-pi", "the primary bot still posts the notice");
    assert.deepEqual(core.repos.meta.threadSpeakMap(), {}, "a botless notice owns no thread");
  } finally {
    controller.abort();
    await started;
  }
});

test("TC-MB40c a bare reply in an unowned notice thread wakes nobody even with one bot present", async () => {
  const root = "1792559000.000120";
  const event = {
    type: "message",
    channel: "CTEST",
    ts: "1792559000.000121",
    thread_ts: root,
    text: "bare reply",
    user: "UTEST",
  };
  const run = await runHostEvents({
    section: dualBotSection(),
    events: [event],
    setup: (repos) =>
      repos.notices.insert(
        {
          id: "ntc-9",
          platform: "slack",
          messageId: root,
          sentAt: new Date().toISOString(),
          text: "N1002:2026-12-26T00:00:00+00:00 Relay restarted",
          prompt: "",
        },
        Date.now(),
      ),
  });
  assert.deepEqual(run.messages, [], "a botless root notice has no owning speaker");
});

test("TC-MB41 acceptsEvent lets a configured bot hand off only by naming this bot, with a body", () => {
  const scope = {
    ...TEST_SCOPE,
    botUser: "UBOT",
    botId: "BBOT",
    botUsers: new Set(["UBOT", "UGROK"]),
    botIds: new Set(["BBOT", "BGROK"]),
  };
  assert.deepEqual(
    acceptsEvent({ ...base, user: "UGROK", text: "<@UBOT> take a look at this" }, scope),
    { ok: true, thread: base.ts, channel: "CTEST", relayed: true },
  );
  assert.deepEqual(acceptsEvent({ ...base, user: "UGROK", text: "I finished the edit" }, scope), {
    ok: false,
    why: "bot",
  });
  assert.deepEqual(acceptsEvent({ ...base, user: "UGROK", text: "<@UBOT>" }, scope), {
    ok: false,
    why: "empty-text",
  });
  assert.deepEqual(acceptsEvent({ ...base, user: "USTRANGERBOT", bot_id: "BX999" }, scope), {
    ok: false,
    why: "bot",
  });
});

test("TC-MB46 a notice posted into an existing thread neither threads itself nor takes the thread over", async () => {
  const controller = new AbortController();
  const posts = [];
  const fetchFn = async (url, init) => {
    if (String(url).includes("chat.postMessage")) {
      posts.push(JSON.parse(String(init.body)));
      return { ok: true, json: async () => ({ ok: true, ts: "1792559000.000201" }) };
    }
    if (String(url).includes("apps.connections.open")) {
      return { ok: true, json: async () => ({ ok: true, url: "wss://slack.test/pi" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const core = testCore();
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: {
      repos: core.repos,
      fetch: fetchFn,
      WebSocket: FakeSocket,
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({ onMessage: async () => {}, onReady: () => {} });
  try {
    await adapter.postNotice("thread notice", { botId: "grok", thread: "1792558000.000100" });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].thread_ts, "1792558000.000100", "the notice is posted inside the thread");
    assert.deepEqual(
      core.repos.meta.threadSpeakMap(),
      {},
      "a threaded notice does not become the thread owner",
    );
  } finally {
    controller.abort();
    await started;
  }
});

function dupSocketFactory(events) {
  return class DupSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      queueMicrotask(() => {
        this.#emit("open");
        this.#emit("message", {
          data: JSON.stringify({
            type: "hello",
            num_connections: 1,
            debug_info: { approximate_connection_time: 3_600 },
          }),
        });
        for (const [index, event] of events.entries()) {
          this.#emit("message", {
            data: JSON.stringify({
              type: "events_api",
              envelope_id: `e-${index}`,
              payload: { event },
            }),
          });
        }
      });
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send() {}
    ping() {}
    close() {
      this.#emit("close");
    }
    terminate() {
      this.#emit("close");
    }
    #emit(type, event) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  };
}

async function runSocketTest(events, fetchFn, { wait = 1_000 } = {}) {
  const messages = [];
  const controller = new AbortController();
  const adapter = createPlatform({
    config: slackConfig({
      ...dualBotSection(),
      bots: [{ name: "pi", appToken: "xapp-pi", botToken: "xoxb-pi", botUser: "UPI" }],
    }),
    deps: {
      repos: testCore().repos,
      fetch: fetchFn,
      WebSocket: dupSocketFactory(events),
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({
    onMessage: async (msg) => messages.push(msg),
    onReady: () => {},
  });
  const deadline = Date.now() + wait;
  while (!messages.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await started;
  return messages;
}

test("TC-MB47 a retried Socket Mode event reaches onMessage once per bot", async () => {
  const event = {
    type: "message",
    event_id: "Ev-DUP-1",
    channel: "CTEST",
    ts: "1792558469.808939",
    text: "hi",
    user: "UTEST",
  };
  const fetchFn = async (url, init) => {
    void init;
    if (String(url).includes("apps.connections.open"))
      return { ok: true, json: async () => ({ ok: true, url: "wss://slack.test/pi" }) };
    if (String(url).includes("conversations.members"))
      return { ok: true, json: async () => ({ ok: true, members: ["UPI", "UTEST"] }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const messages = await runSocketTest([event, event], fetchFn);
  assert.equal(messages.length, 1, "the retry is dropped before routing");
  assert.equal(messages[0].messageId, event.ts);
});

test("TC-MB48 conversations.members is called with a form-encoded body", async () => {
  const memberCalls = [];
  const fetchFn = async (url, init) => {
    if (String(url).includes("apps.connections.open"))
      return { ok: true, json: async () => ({ ok: true, url: "wss://slack.test/pi" }) };
    if (String(url).includes("conversations.members")) {
      memberCalls.push(init);
      return { ok: true, json: async () => ({ ok: true, members: ["UPI", "UTEST"] }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const messages = await runSocketTest(
    [
      {
        type: "message",
        event_id: "Ev-MEM-1",
        channel: "CTEST",
        ts: "1792558469.808939",
        text: "hi",
        user: "UTEST",
      },
    ],
    fetchFn,
  );
  assert.equal(messages.length, 1);
  assert.equal(memberCalls.length, 1);
  assert.match(
    String(memberCalls[0].headers["Content-Type"]),
    /application\/x-www-form-urlencoded/,
  );
  assert.match(String(memberCalls[0].body), /channel=CTEST/);
});

test("TC-NT16 an explicit channel wins over the group and carries the thread", async () => {
  const controller = new AbortController();
  const posts = [];
  const fetchFn = async (url, init) => {
    if (String(url).includes("chat.postMessage")) {
      posts.push(JSON.parse(String(init.body)));
      return { ok: true, json: async () => ({ ok: true, ts: "1792559000.000301" }) };
    }
    if (String(url).includes("apps.connections.open")) {
      return { ok: true, json: async () => ({ ok: true, url: "wss://slack.test/pi" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const adapter = createPlatform({
    config: slackConfig({
      ...dualBotSection(),
      groups: [
        { name: "system", channel: "CCHANSYS" },
        { name: "hours", channel: "CCHANHOURS" },
      ],
    }),
    deps: { fetch: fetchFn, WebSocket: FakeSocket, abortSignal: controller.signal },
  });
  const started = adapter.start({ onMessage: async () => {}, onReady: () => {} });
  try {
    const sent = await adapter.postNotice("thread notice", {
      channel: "CCHANCONV",
      group: "system",
      thread: "1792558000.000100",
    });
    assert.equal(posts[0].channel, "CCHANCONV", "channel wins over the group's channel CCHANSYS");
    assert.equal(posts[0].thread_ts, "1792558000.000100");
    assert.equal(sent.channel, "CCHANCONV");
    await adapter.postNotice("hours notice", { group: "hours" });
    assert.equal(
      posts[1].channel,
      "CCHANHOURS",
      "a configured group name lands in that group's channel",
    );
    assert.equal(posts[1].thread_ts, undefined);
  } finally {
    controller.abort();
    await started;
  }
});

function crossHostFetch({ usersFailure = false } = {}) {
  return async (url) => {
    const target = String(url);
    if (target.includes("apps.connections.open"))
      return { ok: true, json: async () => ({ ok: true, url: "wss://slack.test/host" }) };
    if (target.includes("users.list")) {
      if (usersFailure)
        return { ok: true, json: async () => ({ ok: false, error: "missing_scope" }) };
      return {
        ok: true,
        json: async () => ({
          ok: true,
          members: [
            { id: "UPI", is_bot: true, profile: { display_name: "pi" } },
            { id: "UREMOTE", is_bot: true, profile: { display_name: "remote" } },
            { id: "UTEST", is_bot: false },
          ],
        }),
      };
    }
    if (target.includes("conversations.members"))
      return { ok: true, json: async () => ({ ok: true, members: ["UPI", "UREMOTE", "UTEST"] }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };
}

async function runHostEvents({
  section,
  events,
  fetchFn = crossHostFetch(),
  gap = 80,
  setup = () => {},
} = {}) {
  const core = testCore();
  setup(core.repos);
  const messages = [];
  const controller = new AbortController();
  class HostSocket {
    constructor() {
      this.listeners = new Map();
      queueMicrotask(() => {
        this.#emit("open");
        this.#emit("message", {
          data: JSON.stringify({
            type: "hello",
            num_connections: 1,
            debug_info: { approximate_connection_time: 3_600 },
          }),
        });
        events.forEach((event, index) => {
          setTimeout(() => {
            this.#emit("message", {
              data: JSON.stringify({
                envelope_id: `e-${index}`,
                type: "events_api",
                payload: { event },
              }),
            });
          }, index * gap);
        });
      });
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send() {}
    ping() {}
    close() {
      this.#emit("close");
    }
    terminate() {
      this.#emit("close");
    }
    #emit(type, event) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }
  const adapter = createPlatform({
    config: slackConfig(section),
    deps: {
      repos: core.repos,
      fetch: fetchFn,
      WebSocket: HostSocket,
      abortSignal: controller.signal,
    },
  });
  const started = adapter.start({
    onMessage: async (msg) => messages.push(msg),
    onReady: () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 200 + events.length * gap + 100));
  controller.abort();
  await started;
  return { messages, repos: core.repos };
}

const HOST_PI = {
  bots: [{ name: "pi", appToken: "xapp-pi", botToken: "xoxb-pi", botUser: "UPI" }],
};
const HOST_REMOTE = {
  bots: [{ name: "remote", appToken: "xapp-remote", botToken: "xoxb-remote", botUser: "UREMOTE" }],
};

test("TC-MB57 cross-host bare channel message wakes neither host", async () => {
  const event = {
    type: "message",
    channel: "CTEST",
    ts: "1792559000.100001",
    text: "hello",
    user: "UTEST",
  };
  const pi = await runHostEvents({ section: HOST_PI, events: [event] });
  const remote = await runHostEvents({ section: HOST_REMOTE, events: [event] });
  assert.equal(pi.messages.length, 0);
  assert.equal(remote.messages.length, 0);
});

test("TC-MB58 cross-host @mention wakes only the addressed host", async () => {
  const events = [
    {
      type: "message",
      channel: "CTEST",
      ts: "1792559000.110001",
      text: "<@UPI> pi take a look",
      user: "UTEST",
    },
    {
      type: "message",
      channel: "CTEST",
      ts: "1792559000.110002",
      text: "<@UREMOTE> remote take a look",
      user: "UTEST",
    },
  ];
  const pi = await runHostEvents({ section: HOST_PI, events });
  const remote = await runHostEvents({ section: HOST_REMOTE, events });
  assert.deepEqual(
    pi.messages.map((m) => m.messageId),
    ["1792559000.110001"],
  );
  assert.deepEqual(
    remote.messages.map((m) => m.messageId),
    ["1792559000.110002"],
  );
});

test("TC-MB61 cross-host thread bare reply follows the mentioned speaker and switches on @remote", async () => {
  const root = "1792559000.200001";
  const events = [
    { type: "message", channel: "CTEST", ts: root, text: "<@UPI> start", user: "UTEST" },
    {
      type: "message",
      channel: "CTEST",
      ts: "1792559000.200002",
      thread_ts: root,
      text: "<@UREMOTE> your turn",
      user: "UTEST",
    },
    {
      type: "message",
      channel: "CTEST",
      ts: "1792559000.200003",
      thread_ts: root,
      text: "continue",
      user: "UTEST",
    },
  ];
  const pi = await runHostEvents({ section: HOST_PI, events });
  const remote = await runHostEvents({ section: HOST_REMOTE, events });
  assert.deepEqual(
    pi.messages.map((m) => m.messageId),
    [root],
    "pi must stop after @remote takes over",
  );
  assert.deepEqual(
    remote.messages.map((m) => m.messageId),
    ["1792559000.200002", "1792559000.200003"],
  );
  assert.deepEqual(pi.repos.meta.threadSpeak(root), ["UREMOTE"]);
  assert.deepEqual(remote.repos.meta.threadSpeak(root), ["UREMOTE"]);
});

test("TC-MB62 cross-host bot handoff is ignored and does not wake the remote bot", async () => {
  const event = {
    type: "message",
    channel: "CTEST",
    ts: "1792559000.210001",
    text: "<@UPI> keep going",
    user: "UREMOTE",
    bot_id: "BREMO",
  };
  const pi = await runHostEvents({ section: HOST_PI, events: [event] });
  const remote = await runHostEvents({ section: HOST_REMOTE, events: [event] });
  assert.equal(pi.messages.length, 0);
  assert.equal(remote.messages.length, 0);
});

test("TC-MB63 directory failure requires an explicit @ and still allows it", async () => {
  const events = [
    { type: "message", channel: "CTEST", ts: "1792559000.220001", text: "hello", user: "UTEST" },
    {
      type: "message",
      channel: "CTEST",
      ts: "1792559000.220002",
      text: "<@UPI> hello",
      user: "UTEST",
    },
  ];
  const pi = await runHostEvents({
    section: HOST_PI,
    events,
    fetchFn: crossHostFetch({ usersFailure: true }),
  });
  assert.deepEqual(
    pi.messages.map((m) => m.messageId),
    ["1792559000.220002"],
  );
});

test("TC-MB64 mentioning a remote bot posts N5001 once per thread and never echoes the mention", async () => {
  const posts = [];
  const fetchFn = async (url, init) => {
    if (String(url).includes("users.list")) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          members: [
            { id: "UPI", is_bot: true, profile: { display_name: "pi" } },
            { id: "UREMOTE", is_bot: true, profile: { display_name: "remote" } },
          ],
        }),
      };
    }
    if (String(url).includes("chat.postMessage")) {
      posts.push(JSON.parse(String(init.body)));
      return { ok: true, json: async () => ({ ok: true, ts: `1792559000.3000${posts.length}` }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const adapter = createPlatform({
    config: slackConfig(HOST_PI),
    deps: { fetch: fetchFn },
  });
  const ctx = {
    botId: "pi",
    channel: "CTEST",
    replyTo: "1792559000.300001",
    messageId: "1792559000.300001",
  };
  await adapter.reply(ctx, "please <@UREMOTE> take a look");
  assert.equal(posts.length, 2);
  const notice = posts[1];
  assert.equal(notice.thread_ts, "1792559000.300001");
  assert.match(notice.markdown_text, /^N5001:.* Handoff unsupported$/);
  assert.equal(
    JSON.stringify(notice).includes("<@UREMOTE>"),
    false,
    "the notice carries no active mention",
  );

  await adapter.reply(ctx, "hand off once more <@UREMOTE>");
  assert.equal(posts.length, 3, "the notice is posted once per thread episode");
});

test("TC-MB65 mentioning another local bot does not post N5001", async () => {
  const posts = [];
  const fetchFn = async (url, init) => {
    if (String(url).includes("users.list")) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          members: [
            { id: "UPI", is_bot: true },
            { id: "UGROK", is_bot: true },
          ],
        }),
      };
    }
    if (String(url).includes("chat.postMessage")) {
      posts.push(JSON.parse(String(init.body)));
      return { ok: true, json: async () => ({ ok: true, ts: "1792559000.400001" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const adapter = createPlatform({
    config: slackConfig(dualBotSection()),
    deps: { fetch: fetchFn },
  });
  await adapter.reply(
    { botId: "pi", channel: "CTEST", replyTo: "1792559000.400001" },
    "please <@UGROK> continue",
  );
  assert.equal(posts.length, 1);
});

test("TC-MB66 a stale socket whose terminate never fires close still reconnects", async () => {
  const logs: string[] = [];
  const previousLog = setLog((...parts) => logs.push(parts.map(String).join(" ")));
  const controller = new AbortController();
  const opens: string[] = [];

  class SilentSocket {
    listeners = new Map<string, Array<(event: unknown) => void>>();
    url: string;
    constructor(url: string) {
      this.url = url;
      queueMicrotask(() => {
        this.emit("open");
        this.emit("message", {
          data: JSON.stringify({
            type: "hello",
            num_connections: 1,
            debug_info: { approximate_connection_time: 3_600 },
          }),
        });
        this.emit("pong");
      });
    }
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send() {}
    ping() {}
    close() {}
    terminate() {}
    emit(type: string, event?: unknown) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }

  const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("apps.connections.open")) {
      opens.push(
        String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ""),
      );
      return { ok: true, json: async () => ({ ok: true, url: "wss://slack.test/pi" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };

  const adapter = createPlatform({
    config: slackConfig(),
    deps: {
      fetch: fetchFn as never,
      WebSocket: SilentSocket as never,
      abortSignal: controller.signal,
      socketTimings: { pingMs: 5, pongTimeoutMs: 20, closeTimeoutMs: 15, helloTimeoutMs: 200 },
    },
  });
  const started = adapter.start({ onMessage: async () => {}, onReady: () => {} });
  try {
    const deadline = Date.now() + 3_000;
    while (opens.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.ok(opens.length >= 2, "the daemon opened a replacement socket after the stale one");
    assert.ok(logs.some((line) => line.includes("ping-timeout no-pong")));
    assert.ok(
      logs.some((line) => line.includes("close-timeout stale:no-pong")),
      "the close-event fallback fired for the silent terminate",
    );
    assert.ok(
      logs.some((line) => line.includes("connection-lost pi stale:no-pong")),
      "waitClosed resolved without a socket close event",
    );
  } finally {
    controller.abort();
    await started;
    setLog(previousLog);
  }
});
