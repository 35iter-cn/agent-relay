import test from "node:test";
import assert from "node:assert/strict";
import { adapterSurface } from "./fixtures/adapter-surface.ts";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCore } from "../src/wire.ts";
import {
  MAX_WORKERS,
  SYNTHETIC_SETTLE_MS,
  WORKER_IDLE_MS,
} from "../src/application/shared/limits.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { seedState, wrapCoreWithState, emptyState } from "./fixtures/db-state.ts";
import { configureTimeZone } from "../src/domain/shared/time.ts";
import { seedPromptTree } from "./fixtures/prompts-seed.ts";

configureTimeZone("Asia/Shanghai");

test("TC-AP15a WORKER_IDLE_MS is hard-coded to 3h", () => {
  assert.equal(WORKER_IDLE_MS, 3 * 60 * 60 * 1000);
  assert.equal(SYNTHETIC_SETTLE_MS, 10 * 60 * 1000);
  assert.equal(MAX_WORKERS, 10);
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

function harness({ worker, syntheticSettleMs = 30, workerIdleMs = 60_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-session-del-"));
  const sessionsDir = join(dir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, "2026-01-01T00-00-00_fs-th-abc.jsonl"), "{}\n");
  const promptsDir = join(dir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  seedPromptTree(promptsDir, { message: "CONV {{text}}", identity: "COMMON {{text}}" });
  writeFileSync(join(promptsDir, "unused-platform.md"), "REPLY");
  mkdirSync(join(promptsDir, "messages"), { recursive: true });
  for (const [name, body] of [
    ["stall-notice.md", "stall"],
    ["restart.md", "restart"],
    ["interrupt.md", "interrupt"],
    ["empty-prompt.md", "EMPTY"],
    ["loop-running.md", "loop-run"],
    ["loop-parked.md", "loop-park"],
    ["terminated-cancel.md", "cancel"],
    ["terminated-stalled.md", "stalled"],
    ["terminated-restart.md", "re"],
    ["terminated-loop.md", "tl"],
  ])
    writeFileSync(join(promptsDir, "messages", name), body);
  const configDir = join(dir, ".config/agent-relay");
  mkdirSync(configDir, { recursive: true });
  const config = {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    promptsDir,
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    cli: "agent-relay",
    readEnv: () => ({}),
    envFile: (name) => join(configDir, name),
    commandDir: () => join(configDir, "relay-fake.cmd"),
  };
  const db = openStateDb(":memory:");
  seedState(db, emptyState());
  const replies = [];
  const adapter = {
    ...adapterSurface(),
    name: "fake",
    chunkLimit: 2000,
    timeoutMs: 1000,
    maxWorkers: 2,
    queueDepth: 2,
    worker: "stub",
    piBin: "/bin/true",
    replyRules: "RULES",
    sessionFor: (key) => `fs-${key}`,
    reply: async (inbound, text) => {
      replies.push({ key: inbound.key, text, channel: inbound.channel, replyTo: inbound.replyTo });
      return { messageId: `m-${replies.length}` };
    },
    postNotice: async () => ({ messageId: "n1" }),
  };
  const w = worker ?? controllableWorker();
  const core = wrapCoreWithState(
    createCore({
      adapter,
      config,
      deps: {
        workerFactory: () => w,
        log: () => {},
        syntheticSettleMs,
        workerIdleMs,
        db,
      },
    }),
    db,
  );
  return { core, replies, worker: w, dir, db };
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
    channel: "C1",
    replyTo: "T1",
    messageId: "M1",
  });
  assert.equal(accepted, "accepted");
  await tick(30);
  // Finish the user turn the way ACP does: message_end + agent_settled.
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "first-answer" }],
      stopReason: "stop",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  assert.ok(replies.some((r) => r.text === "first-answer"));

  // Job settled: session listener must still deliver a later wake.
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "auto-wake-body" }],
      stopReason: "stop",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(80);
  const wake = replies.find((r) => r.text === "auto-wake-body");
  assert.ok(wake, `expected auto-wake reply, got ${JSON.stringify(replies)}`);
  assert.equal(wake.key, "th-abc");
  assert.equal(wake.channel, "C1");
});

test("TC-F1 a notice-thread follow-up steers the running reply job", async () => {
  const worker = controllableWorker();
  worker.state = async () => ({ isStreaming: true, pendingMessageCount: 0 });
  const { core, db } = harness({ worker });
  core.repos.notices.insert(
    {
      id: "ntc-1",
      platform: "fake",
      messageId: "m-notice",
      sentAt: new Date().toISOString(),
      botId: "pi",
      code: "N3001",
      text: "The job is stuck",
      prompt: "",
    },
    Date.now(),
  );
  await core.handle({
    key: "th-notice",
    session: "fs-th-notice",
    dedupeId: "m-reply",
    authorId: "u-ok",
    text: "first notice reply",
    channel: "C1",
    replyTo: "m-notice",
    messageId: "M-reply",
    replyIds: ["m-notice"],
  });
  await tick(30);
  const replyJob = Object.values(core.state.jobs).find((job) => job.noticeId === "ntc-1");
  assert.ok(replyJob);
  assert.equal(replyJob.status, "running");
  await core.handle({
    key: "th-notice",
    session: "fs-th-notice",
    dedupeId: "m-follow",
    authorId: "u-ok",
    text: "follow-up while reply runs",
    channel: "C1",
    replyTo: "m-notice",
    messageId: "M-follow",
    replyIds: ["m-notice"],
  });
  await tick(10);
  const row = db.query("SELECT job_id, text, disposition, consumed FROM job_steers").get();
  assert.equal(row.job_id, Number(String(replyJob.id).replace("job-", "")));
  assert.equal(row.disposition, "queued");
  assert.equal(row.consumed, 0);
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "reply done" }],
      stopReason: "stop",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  assert.equal(db.query("SELECT consumed FROM job_steers").get().consumed, 1);
  assert.equal(
    Object.values(core.state.jobs).filter((job) => job.noticeId === "ntc-1").length,
    1,
    "the follow-up did not create a second notice job",
  );
});

test("TC-AP12p streamed answer segments record delivered parts", async () => {
  const { core, worker } = harness();
  await core.handle({
    key: "th-abc",
    session: "fs-th-abc",
    dedupeId: "m1",
    authorId: "u-ok",
    text: "hello",
    channel: "C1",
    replyTo: "T1",
    messageId: "M1",
  });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "streamed-part-answer" }],
      stopReason: "stop",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  const job = Object.values(core.state.jobs)[0];
  assert.equal(job.status, "done");
  assert.equal(job.parts?.length, 1);
  assert.ok(job.parts?.[0]?.messageId);
  assert.ok(job.parts?.[0]?.hash);
});

test("TC-AP12b orphan quiet-word answer after settle is posted", async () => {
  const { core, replies, worker } = harness();
  await core.handle({
    key: "th-abc",
    session: "fs-th-abc",
    dedupeId: "m2",
    authorId: "u-ok",
    text: "hi",
    channel: "C1",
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
  assert.equal(
    replies.length,
    before + 1,
    "conversation-category replies are never filtered on the quiet word",
  );
  assert.match(replies.at(-1).text, /NOOP/);
});

test("TC-AP12c SYNTHETIC_SETTLE_MS delivers when no agent_settled arrives", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 40 });
  await core.handle({
    key: "th-abc",
    session: "fs-th-abc",
    dedupeId: "m3",
    authorId: "u-ok",
    text: "hi",
    channel: "C1",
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
    message: {
      role: "assistant",
      content: [{ type: "text", text: "late-wake" }],
      stopReason: "stop",
    },
  });
  // no agent_settled
  await tick(120);
  assert.ok(replies.some((r) => r.text === "late-wake"));
});

test("TC-AP12d orphan streaming frames open a synthetic job and hold the next user turn", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 60 });
  const base = {
    key: "th-abc",
    session: "fs-th-abc",
    authorId: "u-ok",
    channel: "C1",
    replyTo: "T1",
  };
  await core.handle({ ...base, dedupeId: "s1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "first-answer" }],
      stopReason: "stop",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;

  // A host auto-wake turn streams content but sends no terminal frame.
  worker.emit({ type: "turn_start" });
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "wake-body" }] },
  });
  // The next user message must queue behind the wake, not start a turn.
  const accepted = await core.handle({
    ...base,
    dedupeId: "s2",
    messageId: "M2",
    text: "second question",
  });
  assert.equal(accepted, "accepted");
  await tick(30);
  assert.equal(
    worker.prompts.some((p) => String(p?.text ?? p).includes("second question")),
    false,
    "user turn waits for the wake",
  );

  await tick(120);
  assert.ok(
    replies.slice(before).some((r) => r.text === "wake-body"),
    "wake text is delivered from streaming frames",
  );
  await tick(60);
  assert.ok(
    worker.prompts.some((p) => String(p?.text ?? p).includes("second question")),
    "user turn starts after the wake settles",
  );
});

test("TC-AP12j interrupting a synthetic wake releases its worker slot", async () => {
  const worker = controllableWorker();
  worker.steerMode = "none";
  worker.abort = async () => {};
  const { core } = harness({ worker, syntheticSettleMs: 500 });
  const base = {
    key: "th-abc",
    session: "fs-th-abc",
    authorId: "u-ok",
    channel: "C1",
    replyTo: "T1",
  };
  await core.handle({ ...base, dedupeId: "j1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  assert.equal(core.stats().running, 0);

  worker.emit({ type: "turn_start" });
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "wake" }] },
  });
  assert.equal(core.stats().running, 1, "the wake opens a synthetic job");
  await core.handle({ ...base, dedupeId: "j2", messageId: "M2", text: "second" });
  assert.equal(core.stats().running, 1, "the interrupted wake releases its slot");
  await tick(20);
  assert.equal(worker.prompts.length, 2, "the follow-up turn starts after the interruption");
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "second-answer" }],
      stopReason: "stop",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  assert.equal(core.stats().running, 0);
});

test("TC-AP12g a wake whose body repeats the last delivery is still posted, and logged as a duplicate", async () => {
  const { core, replies, worker, dir } = harness({ syntheticSettleMs: 40 });
  const base = {
    key: "th-abc",
    session: "fs-th-abc",
    authorId: "u-ok",
    channel: "C1",
    replyTo: "T1",
  };
  const body = "the same answer";
  await core.handle({ ...base, dedupeId: "d1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: body }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;

  // A host turn with no job repeats the body the previous turn already delivered.
  worker.emit({ type: "turn_start" });
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: body }] },
  });
  await tick(120);

  assert.deepEqual(
    replies.slice(before).map((r) => r.text),
    [body],
    "a repeated body is still a delivery",
  );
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
  const base = {
    key: "th-abc",
    session: "fs-th-abc",
    authorId: "u-ok",
    channel: "C1",
    replyTo: "T1",
  };
  await core.handle({ ...base, dedupeId: "t1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "first-answer" }],
      stopReason: "stop",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "narration-before-tool" }],
      stopReason: "toolUse",
    },
  });
  await tick(150);
  assert.deepEqual(
    replies.slice(before).map((r) => r.text),
    [],
  );
});

test("TC-AP13 RPC idle 3h clock is reset by an active job and closes when idle", async () => {
  const { core, worker } = harness({ workerIdleMs: 60 });
  const base = {
    key: "th-abc",
    session: "fs-th-abc",
    authorId: "u-ok",
    channel: "C1",
    replyTo: "T1",
  };
  await core.handle({ ...base, dedupeId: "i1", messageId: "M1", text: "first" });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "first-answer" }],
      stopReason: "stop",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(40);
  // A new turn arrives before the idle clock expires: it must not be closed.
  await core.handle({ ...base, dedupeId: "i2", messageId: "M2", text: "second" });
  await tick(90);
  assert.equal(worker.closed, 0, "an active job keeps the worker alive");
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "second-answer" }],
      stopReason: "stop",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(120);
  assert.ok(worker.closed >= 1, "idle worker closes after WORKER_IDLE_MS");
});

test("TC-AP15b worker idle and synthetic settle are runtime values, not config keys", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 20, workerIdleMs: 80 });
  const base = {
    key: "th-abc",
    session: "fs-th-abc",
    authorId: "u-ok",
    channel: "C1",
    replyTo: "T1",
  };
  await core.handle({ ...base, dedupeId: "c1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "wake-config" }] },
  });
  await tick(60);
  assert.ok(
    replies.some((r) => r.text === "wake-config"),
    "syntheticSettleMs from the runtime seam",
  );
  await tick(120);
  assert.ok(worker.closed >= 1, "workerIdleMs from the runtime seam");
});

test("TC-AP12f a tool boundary drops the narration and a later closing message is the only post", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 500 });
  const base = {
    key: "th-abc",
    session: "fs-th-abc",
    authorId: "u-ok",
    channel: "C1",
    replyTo: "T1",
  };
  await core.handle({ ...base, dedupeId: "f1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;

  // Orphan turn: narration, tool boundary, then the closing message.
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "narration-before-tool" }] },
  });
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "narration-before-tool" }],
      stopReason: "toolUse",
    },
  });
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "closing-answer" }] },
  });
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "closing-answer" }],
      stopReason: "stop",
    },
  });
  await tick(80);
  assert.deepEqual(
    replies.slice(before).map((r) => r.text),
    ["closing-answer"],
  );

  // Orphan turn that ends on the tool boundary with no closing text: nothing is flushed.
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "only-narration" }] },
  });
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "only-narration" }],
      stopReason: "toolUse",
    },
  });
  const after = replies.length;
  await tick(120);
  assert.deepEqual(
    replies.slice(after).map((r) => r.text),
    [],
  );
});

test("TC-AP12h a substantial toolUse narration posts on its own ahead of the closing message", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 500 });
  const base = {
    key: "th-abc",
    session: "fs-th-abc",
    authorId: "u-ok",
    channel: "C1",
    replyTo: "T1",
  };
  await core.handle({ ...base, dedupeId: "h1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;

  const narration =
    "the batch run finished; everything succeeded, nothing failed. Of 98 videos, 94 have kept segments; the 4 with zero keep were deleted from the source. The merged cut totals 6359 seconds and 1.84GB, concatenated in date order. The originals on the NAS were read-only throughout, not a byte touched. The keep/delete details for every video are recorded in the verdicts directory, ready to reconcile at any time.";
  assert.ok(narration.trim().length >= 120, "the test narration must clear the threshold");

  // Orphan turn: substantial narration, tool boundary, then the closing message.
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: narration }] },
  });
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: narration }],
      stopReason: "toolUse",
    },
  });
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "closing-answer" }] },
  });
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "closing-answer" }],
      stopReason: "stop",
    },
  });
  await tick(80);
  assert.deepEqual(
    replies.slice(before).map((r) => r.text),
    [narration, "closing-answer"],
    "auto-wake streams like a conversation: narration, then the closing message",
  );
});

test("TC-AP12i a synthetic turn that ends on a tool boundary delivers its narration", async () => {
  const { core, replies, worker } = harness({ syntheticSettleMs: 500 });
  const base = {
    key: "th-abc",
    session: "fs-th-abc",
    authorId: "u-ok",
    channel: "C1",
    replyTo: "T1",
  };
  await core.handle({ ...base, dedupeId: "i1", messageId: "M1", text: "hello" });
  await tick(30);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(60);
  const before = replies.length;

  const narration =
    "the batch run finished; everything succeeded, nothing failed. Of 98 videos, 94 have kept segments; the 4 with zero keep were deleted from the source. The merged cut totals 6359 seconds and 1.84GB, concatenated in date order. The originals on the NAS were read-only throughout, not a byte touched. The keep/delete details for every video are recorded in the verdicts directory, ready to reconcile at any time.";
  assert.ok(narration.trim().length >= 120, "the test narration must clear the threshold");

  // Orphan turn: substantial narration on a tool boundary, then settle with no closing message.
  worker.emit({ type: "turn_start" });
  worker.emit({
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: narration }] },
  });
  worker.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: narration }],
      stopReason: "toolUse",
    },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(80);
  assert.deepEqual(
    replies.slice(before).map((r) => r.text),
    [narration],
    "the narration is delivered as the round's answer, not dropped",
  );
});
