import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { createCore, WORKER_IDLE_MS, SYNTHETIC_SETTLE_MS } from "../src/runtime/core.mjs";
import { emptyState } from "../src/state/schema.mjs";
import { DEFAULTS } from "../src/config.mjs";
import { writeJsonAtomic } from "../src/shared/json.mjs";
import { configureTimeZone } from "../src/shared/time.mjs";

configureTimeZone("Asia/Shanghai");

test("TC-AP15a WORKER_IDLE_MS is hard-coded to 3h", () => {
  assert.equal(WORKER_IDLE_MS, 3 * 60 * 60 * 1000);
  assert.equal(SYNTHETIC_SETTLE_MS, 10 * 60 * 1000);
});

function controllableWorker() {
  const listeners = new Set();
  const exitListeners = new Set();
  const worker = {
    mode: "rpc",
    pid: 424242,
    prompts: [],
    exited: () => false,
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onExit(fn) {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    },
    async state() {
      return { sessionId: "ses-test" };
    },
    async command() {
      return { sessionId: "ses-test" };
    },
    async prompt(text) {
      worker.prompts.push(text);
      return "started";
    },
    async steer() {
      return "queued";
    },
    kill() {},
    stderrTail: () => "",
    emit(record) {
      for (const fn of [...listeners]) fn(record);
    },
    closed: 0,
    close: async () => {
      worker.closed += 1;
    },
  };
  return worker;
}

function harness({ worker, syntheticSettleMs = 30, workerIdleMs = 60_000, configRelay = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-session-del-"));
  const sessionsDir = join(dir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, "2026-01-01T00-00-00_fs-th-abc.jsonl"), "{}\n");
  const promptsDir = join(dir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "common.md"), "COMMON {{text}}");
  writeFileSync(join(promptsDir, "unused-platform.md"), "REPLY");
  writeFileSync(join(promptsDir, "message.md"), "CONV {{text}}");
  mkdirSync(join(promptsDir, "messages"), { recursive: true });
  for (const [name, body] of [
    ["stall-notice.md", "stall"],
    ["restart.md", "restart"],
    ["interrupt.md", "interrupt"],
    ["empty-prompt.md", "EMPTY"],
    ["budget-notice.md", "budget"],
    ["budget-terminated.md", "capped"],
    ["loop-running.md", "loop-run"],
    ["loop-parked.md", "loop-park"],
    ["terminated-cancel.md", "cancel"],
    ["terminated-stalled.md", "stalled"],
    ["terminated-restart.md", "re"],
    ["terminated-loop.md", "tl"],
  ]) writeFileSync(join(promptsDir, "messages", name), body);
  const configDir = join(dir, ".config/agent-relay");
  mkdirSync(configDir, { recursive: true });
  const config = {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    sessionsDir,
    promptsDir,
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    cli: "agent-relay",
    readEnv: () => ({}),
    envFile: (name) => join(configDir, name),
    stateFile: (platform) => join(configDir, `relay-${platform}.json`),
    commandDir: (platform) => join(configDir, `relay-${platform}.cmd`),
    ...(configRelay ? { options: { relay: configRelay } } : {}),
  };
  writeJsonAtomic(config.stateFile("fake"), emptyState());
  const replies = [];
  const adapter = {
    name: "fake",
    allowedUser: "u-ok",
    chunkLimit: 2000,
    timeoutMs: 1000,
    maxWorkers: 2,
    queueDepth: 2,
    worker: "stub",
    piBin: "/bin/true",
    replyRules: "RULES",
    sessionFor: (key) => `fs-${key}`,
    reply: async (inbound, text) => {
      replies.push({ key: inbound.key, text, chatId: inbound.chatId, replyTo: inbound.replyTo });
      return { messageId: `m-${replies.length}` };
    },
    postNotice: async () => ({ messageId: "n1" }),
  };
  const w = worker ?? controllableWorker();
  const core = createCore({
    adapter,
    config,
    deps: {
      workerFactory: () => w,
      log: () => {},
      ...(configRelay ? {} : { syntheticSettleMs, workerIdleMs }),
    },
  });
  return { core, replies, worker: w, dir };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test("TC-AP12 settle then auto-wake assistant text reaches the original thread", async () => {
  const { core, replies, worker } = harness();
  const accepted = await core.handle({
    key: "th-abc",
    session: "fs-th-abc",
    dedupeId: "m1",
    authorId: "u-ok",
    text: "hello",
    chatId: "C1",
    replyTo: "T1",
    messageId: "M1",
  });
  assert.equal(accepted, "accepted");
  await tick(30);
  // Finish the user turn the way ACP does: message_end + agent_settled.
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "first-answer" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  assert.ok(replies.some((r) => r.text === "first-answer"));

  // Job settled: session listener must still deliver a later wake.
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "auto-wake-body" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(80);
  const wake = replies.find((r) => r.text === "auto-wake-body");
  assert.ok(wake, `expected auto-wake reply, got ${JSON.stringify(replies)}`);
  assert.equal(wake.key, "th-abc");
  assert.equal(wake.chatId, "C1");
});

test("TC-AP12b orphan NOOP after settle is not posted", async () => {
  const { core, replies, worker } = harness();
  await core.handle({
    key: "th-abc",
    session: "fs-th-abc",
    dedupeId: "m2",
    authorId: "u-ok",
    text: "hi",
    chatId: "C1",
    replyTo: "T1",
  });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  const before = replies.length;
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "NOOP" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(80);
  assert.equal(replies.length, before);
});

test("TC-AP12c SYNTHETIC_SETTLE_MS delivers when no agent_settled arrives", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 40 });
  await core.handle({
    key: "th-abc",
    session: "fs-th-abc",
    dedupeId: "m3",
    authorId: "u-ok",
    text: "hi",
    chatId: "C1",
    replyTo: "T1",
  });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "late-wake" }], stopReason: "stop" },
  });
  // no agent_settled
  await tick(120);
  assert.ok(replies.some((r) => r.text === "late-wake"));
});

test("TC-AP12d orphan streaming frames open a synthetic job and hold the next user turn", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 60 });
  const base = { key: "th-abc", session: "fs-th-abc", authorId: "u-ok", chatId: "C1", replyTo: "T1" };
  await core.handle({ ...base, dedupeId: "s1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first-answer" }], stopReason: "stop" } });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;

  // A host auto-wake turn streams content but sends no terminal frame.
  worker.emit({ type: "turn_start" });
  worker.emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "wake-body" }] } });
  // The next user message must queue behind the wake, not start a turn.
  const accepted = await core.handle({ ...base, dedupeId: "s2", messageId: "M2", text: "second question" });
  assert.equal(accepted, "accepted");
  await tick(30);
  assert.equal(worker.prompts.some((p) => String(p?.text ?? p).includes("second question")), false, "user turn waits for the wake");

  await tick(120);
  assert.ok(replies.slice(before).some((r) => r.text === "wake-body"), "wake text is delivered from streaming frames");
  await tick(60);
  assert.ok(worker.prompts.some((p) => String(p?.text ?? p).includes("second question")), "user turn starts after the wake settles");
});

test("TC-AP12g a wake whose body repeats the last delivery is still posted, and logged as a duplicate", async () => {
  const { core, replies, worker, dir } = harness({ syntheticSettleMs: 40 });
  const base = { key: "th-abc", session: "fs-th-abc", authorId: "u-ok", chatId: "C1", replyTo: "T1" };
  const body = "同一个答案";
  await core.handle({ ...base, dedupeId: "d1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: body }], stopReason: "stop" } });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;

  // A host turn with no job repeats the body the previous turn already delivered.
  worker.emit({ type: "turn_start" });
  worker.emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: body }] } });
  await tick(120);

  assert.deepEqual(replies.slice(before).map((r) => r.text), [body], "a repeated body is still a delivery");
  const logDir = join(dir, "logs", "fake");
  const events = readdirSync(logDir)
    .flatMap((name) => readFileSync(join(logDir, name), "utf8").split("\n"))
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const duplicate = events.find((event) => event.event === "synthetic-duplicate");
  assert.equal(duplicate?.key, "th-abc");
  assert.equal(duplicate?.chars, body.length, "the log carries the body length the reader needs");
});

test("TC-AP12e pre-tool narration is not posted after settle", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 40 });
  const base = { key: "th-abc", session: "fs-th-abc", authorId: "u-ok", chatId: "C1", replyTo: "T1" };
  await core.handle({ ...base, dedupeId: "t1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first-answer" }], stopReason: "stop" } });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "narration-before-tool" }], stopReason: "toolUse" } });
  await tick(150);
  assert.deepEqual(replies.slice(before).map((r) => r.text), []);
});

test("TC-AP13 RPC idle 3h clock is reset by an active job and closes when idle", async () => {
  const { core, worker } = harness({ workerIdleMs: 60 });
  const base = { key: "th-abc", session: "fs-th-abc", authorId: "u-ok", chatId: "C1", replyTo: "T1" };
  await core.handle({ ...base, dedupeId: "i1", messageId: "M1", text: "first" });
  await tick(30);
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first-answer" }], stopReason: "stop" } });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(40);
  // A new turn arrives before the idle clock expires: it must not be closed.
  await core.handle({ ...base, dedupeId: "i2", messageId: "M2", text: "second" });
  await tick(90);
  assert.equal(worker.closed, 0, "an active job keeps the worker alive");
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second-answer" }], stopReason: "stop" } });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(120);
  assert.ok(worker.closed >= 1, "idle worker closes after WORKER_IDLE_MS");
});

test("TC-AP15b worker idle and synthetic settle come from relay.worker config", async () => {
  const relay = {
    ...DEFAULTS.relay,
    worker: { ...DEFAULTS.relay.worker, idleMs: 80, syntheticSettleMs: 20 },
  };
  const { core, replies, worker } = harness({ configRelay: relay });
  const base = { key: "th-abc", session: "fs-th-abc", authorId: "u-ok", chatId: "C1", replyTo: "T1" };
  await core.handle({ ...base, dedupeId: "c1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" } });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  worker.emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "wake-config" }] } });
  await tick(60);
  assert.ok(replies.some((r) => r.text === "wake-config"), "syntheticSettleMs from config");
  await tick(120);
  assert.ok(worker.closed >= 1, "worker.idleMs from config");
});

test("TC-AP12f a tool boundary drops the narration and a later closing message is the only post", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 500 });
  const base = { key: "th-abc", session: "fs-th-abc", authorId: "u-ok", chatId: "C1", replyTo: "T1" };
  await core.handle({ ...base, dedupeId: "f1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" } });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;

  // Orphan turn: narration, tool boundary, then the closing message.
  worker.emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "narration-before-tool" }] } });
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "narration-before-tool" }], stopReason: "toolUse" } });
  worker.emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "closing-answer" }] } });
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "closing-answer" }], stopReason: "stop" } });
  await tick(80);
  assert.deepEqual(replies.slice(before).map((r) => r.text), ["closing-answer"]);

  // Orphan turn that ends on the tool boundary with no closing text: nothing is flushed.
  worker.emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "only-narration" }] } });
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "only-narration" }], stopReason: "toolUse" } });
  const after = replies.length;
  await tick(120);
  assert.deepEqual(replies.slice(after).map((r) => r.text), []);
});
