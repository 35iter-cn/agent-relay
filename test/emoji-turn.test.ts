import test from "node:test";
import assert from "node:assert/strict";
import { adapterSurface } from "./fixtures/adapter-surface.ts";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCore } from "../src/wire.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { seedState, wrapCoreWithState, emptyState } from "./fixtures/db-state.ts";
import { configureTimeZone } from "../src/domain/shared/time.ts";

configureTimeZone("Asia/Shanghai");

function controllableWorker({ steerable = true } = {}) {
  const listeners = new Set();
  const exitListeners = new Set();
  const worker = {
    mode: "acp",
    pid: 777001,
    prompts: [],
    streaming: false,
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
      return { sessionId: "ses-emoji", isStreaming: worker.streaming, pendingMessageCount: 0 };
    },
    async command() {
      return { sessionId: "ses-emoji" };
    },
    async prompt(text) {
      worker.prompts.push(text);
      worker.streaming = true;
      worker.emit({ type: "turn_waiting" });
      return "started";
    },
    async steer() {
      return steerable ? "queued" : null;
    },
    kill() {},
    stderrTail: () => "",
    emit(record) {
      if (record.type === "turn_settled") worker.streaming = false;
      for (const fn of [...listeners]) fn(record);
    },
    close: async () => {},
  };
  return worker;
}

function harness({ progressDelay = 0, steerable = true, maxWorkers = 2, backlogLimit } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-emoji-"));
  const sessionsDir = join(dir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, "2026-01-01T00-00-00_fs-th-e.jsonl"), "{}\n");
  const promptsDir = join(dir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "common.md"), "COMMON {{text}}");
  writeFileSync(join(promptsDir, "message.md"), "CONV {{text}}");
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
  const statusCalls = [];
  const activeStatuses = new Map();
  const w = controllableWorker({ steerable });
  const adapter = {
    ...adapterSurface(),
    name: "fake",
    chunkLimit: 2000,
    timeoutMs: 1000,
    maxWorkers,
    queueDepth: 2,
    worker: "stub",
    piBin: "/bin/true",
    replyRules: "REPLY",
    sessionFor: (key) => `fs-${key}`,
    reply: async () => ({ messageId: "out-1" }),
    postNotice: async () => ({ messageId: "n1" }),
    onProgress: async ({ jobId, channel, replyTo, messageId }) => {
      if (progressDelay) await new Promise((r) => setTimeout(r, progressDelay));
      const thread = replyTo ?? messageId ?? "root";
      const key = `${channel}:${thread}`;
      if (!activeStatuses.has(key)) activeStatuses.set(key, new Set());
      activeStatuses.get(key).add(String(jobId));
      statusCalls.push({ op: "processing", jobId, channel, thread });
      return { mode: "agent_session", messageId: thread, name: null };
    },
    onProgressDone: async ({ jobId, channel, replyTo, messageId }) => {
      const thread = replyTo ?? messageId ?? "root";
      const key = `${channel}:${thread}`;
      const active = activeStatuses.get(key);
      if (!active) return;
      active.delete(String(jobId));
      if (active.size) return;
      activeStatuses.delete(key);
      statusCalls.push({ op: "active", jobId, channel });
    },
  };
  const core = wrapCoreWithState(
    createCore({
      adapter,
      config,
      deps: {
        workerFactory: () => w,
        log: () => {},
        workerIdleMs: 60_000,
        db,
        ...(backlogLimit !== undefined ? { backlogLimit } : {}),
      },
    }),
    db,
  );
  return { core, statusCalls, worker: w, db };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const conversation = (key, over = {}) => ({
  key,
  session: `fs-${key}`,
  authorId: "u-ok",
  channel: "C1",
  replyTo: "T1",
  ...over,
});

const statuses = (calls) => calls.map((c) => c.op);

test("TC-AP5a single status: accepted processing, settle active", async () => {
  const { core, statusCalls, worker } = harness();
  await core.handle(conversation("th-e", { dedupeId: "m-e1", messageId: "M-e1", text: "hello" }));
  await tick(40);
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-e");
  assert.ok(job);
  assert.equal(job.waitingFirstFrame, true);
  assert.deepEqual(statusCalls, [{ op: "processing", jobId: job.id, channel: "C1", thread: "T1" }]);

  worker.emit({ type: "turn_start" });
  await tick(40);
  assert.equal(job.waitingFirstFrame, false);
  assert.equal(statusCalls.length, 1, "turn_start does not add another status call");

  worker.emit({
    type: "turn_settled",
    text: "ok",
    stopReason: "stop",
    aborted: false,
  });
  await tick(80);
  assert.deepEqual(statuses(statusCalls), ["processing", "active"]);
  assert.equal(job.progress, null);
});

test("TC-AP5b interrupt clears the status", async () => {
  const { core, statusCalls, worker } = harness();
  await core.handle(conversation("th-e2", { dedupeId: "m-e2", messageId: "M-e2", text: "hello" }));
  await tick(40);
  const job = Object.values(core.state.jobs).find(
    (j) => j.key === "th-e2" && j.status === "running",
  );
  assert.ok(job);
  core.cancel(job.key);
  worker.emit({ type: "turn_settled", text: "", stopReason: "aborted", aborted: true });
  await tick(80);
  assert.deepEqual(statuses(statusCalls), ["processing", "active"]);
});

test("TC-AP44 an auto-wake turn shows processing and returns to active after settle", async () => {
  const { core, statusCalls, worker } = harness();
  await core.handle(conversation("th-w", { dedupeId: "m-w1", messageId: "M-w1", text: "hello" }));
  await tick(40);
  worker.emit({
    type: "turn_settled",
    text: "first-answer",
    stopReason: "stop",
    aborted: false,
  });
  await tick(80);
  assert.deepEqual(statuses(statusCalls), ["processing", "active"]);

  worker.emit({ type: "turn_start" });
  await tick(40);
  const wake = Object.values(core.state.jobs).find((j) => j.key === "th-w" && j.ephemeral);
  assert.ok(wake, "turn_start opens an ephemeral auto-wake job");
  assert.deepEqual(statuses(statusCalls), ["processing", "active", "processing"]);

  worker.emit({
    type: "turn_settled",
    text: "wake-body",
    stopReason: "stop",
    aborted: false,
  });
  await tick(80);
  assert.deepEqual(statuses(statusCalls), ["processing", "active", "processing", "active"]);
  assert.equal(wake.progress, null);
});

test("TC-AP45 a quiet auto-wake turn still clears processing", async () => {
  const { core, statusCalls, worker } = harness();
  await core.handle(
    conversation("th-qw", { dedupeId: "m-qw1", messageId: "M-qw1", text: "hello" }),
  );
  await tick(40);
  worker.emit({
    type: "turn_settled",
    text: "first-answer",
    stopReason: "stop",
    aborted: false,
  });
  await tick(80);

  worker.emit({ type: "turn_start" });
  await tick(40);
  worker.emit({
    type: "turn_settled",
    text: "",
    stopReason: "stop",
    aborted: false,
  });
  await tick(80);
  assert.deepEqual(statuses(statusCalls), ["processing", "active", "processing", "active"]);
});

test("TC-AP46 a terminal-only auto-wake without turn_start adds no status call", async () => {
  const { core, statusCalls, worker } = harness();
  await core.handle(
    conversation("th-tw", { dedupeId: "m-tw1", messageId: "M-tw1", text: "hello" }),
  );
  await tick(40);
  worker.emit({
    type: "turn_settled",
    text: "first-answer",
    stopReason: "stop",
    aborted: false,
  });
  await tick(80);

  worker.emit({
    type: "turn_settled",
    text: "late-wake",
    stopReason: "stop",
    aborted: false,
  });
  await tick(80);
  assert.deepEqual(statuses(statusCalls), ["processing", "active"]);
});

test("TC-AP11 a queued message keeps processing until the active turn ends, and queued cancel does not clear it", async () => {
  const { core, statusCalls } = harness({ steerable: false });
  const base = conversation("th-q");
  await core.handle({ ...base, dedupeId: "m-q1", messageId: "M-q1", text: "first" });
  await tick(40);
  await core.handle({ ...base, dedupeId: "m-q2", messageId: "M-q2", text: "second" });
  await tick(40);
  const second = Object.values(core.state.jobs).find(
    (j) => j.key === "th-q" && j.inbound?.messageId === "M-q2",
  );
  assert.ok(second);
  assert.equal(second.status, "queued");
  assert.deepEqual(statuses(statusCalls), ["processing", "processing"]);

  await core.cancelJob({ job: second.id });
  await tick(40);
  assert.equal(statuses(statusCalls).at(-1), "processing");
});

test("TC-AP11b a backlog rejection never sets a status", async () => {
  const { core, statusCalls } = harness({ maxWorkers: 0, backlogLimit: 2 });
  const base = conversation("th-b");
  await core.handle({ ...base, dedupeId: "m-b1", messageId: "M-b1", text: "first" });
  await tick(40);
  assert.deepEqual(statuses(statusCalls), ["processing"]);

  const result = await core.handle({
    ...base,
    dedupeId: "m-b2",
    messageId: "M-b2",
    text: "second",
  });
  await tick(40);
  assert.equal(result, "backlog");
  assert.deepEqual(statuses(statusCalls), ["processing"]);
  const failed = Object.values(core.state.jobs).find((j) => j.inbound?.messageId === "M-b2");
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "queue-backlog");
});

test("TC-AP11c a delayed status call is still cleared when the turn finishes first", async () => {
  const { core, statusCalls, worker } = harness({ progressDelay: 80 });
  await core.handle(
    conversation("th-fast", { dedupeId: "m-f1", messageId: "M-f1", text: "quick" }),
  );
  await tick(10);
  worker.emit({ type: "turn_start" });
  await tick(5);
  worker.emit({
    type: "turn_settled",
    text: "done",
    stopReason: "stop",
    aborted: false,
  });
  await tick(200);
  assert.deepEqual(statuses(statusCalls), ["processing", "active"]);
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-fast");
  assert.equal(job.progress, null);
});

test("TC-AP11e the prompt is not blocked by a slow status call", async () => {
  const { core, statusCalls, worker } = harness({ progressDelay: 200 });
  await core.handle(conversation("th-p", { dedupeId: "m-p1", messageId: "M-p1", text: "go" }));
  await tick(10);
  assert.equal(worker.prompts.length, 1, "prompt reached the worker before the status resolved");
  assert.equal(statusCalls.length, 0, "the status call is still pending");
  await tick(250);
  assert.deepEqual(statuses(statusCalls), ["processing"]);

  worker.emit({ type: "turn_start" });
  worker.emit({ type: "turn_settled", text: "ok", stopReason: "stop", aborted: false });
  await tick(50);
  assert.deepEqual(statuses(statusCalls), ["processing", "active"]);
});

test("TC-AP11d a steer message keeps the thread processing without another status call", async () => {
  const { core, statusCalls, worker } = harness({ steerable: true });
  const base = conversation("th-s");
  await core.handle({ ...base, dedupeId: "m-s1", messageId: "M-s1", text: "first" });
  await tick(40);
  await core.handle({ ...base, dedupeId: "m-s2", messageId: "M-s2", text: "steer" });
  await tick(40);
  assert.deepEqual(statuses(statusCalls), ["processing"]);
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-s");
  assert.equal(job.steers?.[0]?.messageId, "M-s2");

  worker.emit({
    type: "turn_settled",
    text: "ok",
    stopReason: "stop",
    aborted: false,
  });
  await tick(80);
  assert.deepEqual(statuses(statusCalls), ["processing", "active"]);
});

test("TC-AP41 consecutive steers keep one processing status", async () => {
  const { core, statusCalls, worker } = harness({ steerable: true });
  const base = conversation("th-m");
  await core.handle({ ...base, dedupeId: "m-m1", messageId: "M-m1", text: "first" });
  await tick(40);
  await core.handle({ ...base, dedupeId: "m-m2", messageId: "M-m2", text: "second" });
  await tick(40);
  await core.handle({ ...base, dedupeId: "m-m3", messageId: "M-m3", text: "third" });
  await tick(40);
  assert.deepEqual(statuses(statusCalls), ["processing"]);
  const jobs = Object.values(core.state.jobs).filter((j) => j.key === "th-m");
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].steers.length, 2);
  worker.emit({
    type: "turn_settled",
    text: "ok",
    stopReason: "stop",
    aborted: false,
  });
  await tick(80);
  assert.deepEqual(statuses(statusCalls), ["processing", "active"]);
});

test("TC-AP42 a refused steer leaves the status processing", async () => {
  const { core, statusCalls } = harness({ steerable: false });
  const base = conversation("th-r");
  await core.handle({ ...base, dedupeId: "m-r1", messageId: "M-r1", text: "first" });
  await tick(40);
  await core.handle({ ...base, dedupeId: "m-r2", messageId: "M-r2", text: "second" });
  await tick(40);
  assert.equal(statuses(statusCalls).at(-1), "processing");
  assert.equal(
    statusCalls.some((c) => c.op === "active"),
    false,
  );
});

test("TC-AP43 an interject that replaces the turn still settles back to active", async () => {
  const { core, statusCalls, worker } = harness({ steerable: false });
  worker.steerMode = "none";
  worker.abort = async () => {
    worker.emit({ type: "turn_settled", text: "", stopReason: "aborted", aborted: true });
    return { ok: true };
  };
  const base = conversation("th-i");
  await core.handle({ ...base, dedupeId: "m-i1", messageId: "M-i1", text: "first" });
  await tick(40);
  await core.handle({ ...base, dedupeId: "m-i2", messageId: "M-i2", text: "second" });
  await tick(80);
  assert.deepEqual(statuses(statusCalls), ["processing", "active", "processing"]);
});
