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
import { PROGRESS_EMOJI } from "../src/adapters/slack/api.ts";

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
      if (record.type === "agent_settled") worker.streaming = false;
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
  const reactions = [];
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
    addReceipt: async ({ messageId, channel }) => {
      reactions.push({ op: "add", name: PROGRESS_EMOJI, messageId, channel });
      return { messageId, name: PROGRESS_EMOJI, channel };
    },
    removeReceipt: async ({ receipt }) => {
      reactions.push({
        op: "remove",
        name: receipt?.name ?? PROGRESS_EMOJI,
        messageId: receipt?.messageId,
      });
    },
    onProgress: async ({ messageId, channel }) => {
      if (progressDelay) await new Promise((r) => setTimeout(r, progressDelay));
      reactions.push({ op: "add", name: PROGRESS_EMOJI, messageId, channel });
      return { mode: "reaction", messageId, name: PROGRESS_EMOJI };
    },
    onProgressDone: async ({ progress }) => {
      if (progress)
        reactions.push({
          op: "remove",
          name: progress.name ?? PROGRESS_EMOJI,
          messageId: progress.messageId,
        });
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
  return { core, reactions, worker: w, db };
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

test("TC-AP5a single emoji: accepted → running → cleared", async () => {
  const { core, reactions, worker } = harness();
  await core.handle(conversation("th-e", { dedupeId: "m-e1", messageId: "M-e1", text: "hello" }));
  await tick(40);
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-e");
  assert.ok(job);
  assert.equal(job.waitingFirstFrame, true);
  assert.deepEqual(
    reactions.filter((r) => r.op === "add").map((r) => [r.name, r.messageId]),
    [[PROGRESS_EMOJI, "M-e1"]],
  );
  assert.equal(
    reactions.some((r) => r.name === "inbox_tray"),
    false,
  );

  worker.emit({ type: "turn_start" });
  await tick(40);
  assert.equal(job.waitingFirstFrame, false);
  assert.equal(
    reactions.filter((r) => r.op === "add").length,
    1,
    "turn_start does not add another emoji",
  );
  assert.equal(
    reactions.filter((r) => r.op === "remove").length,
    0,
    "turn_start does not remove it",
  );

  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(80);
  assert.deepEqual(
    reactions.filter((r) => r.op === "remove").map((r) => [r.name, r.messageId]),
    [[PROGRESS_EMOJI, "M-e1"]],
  );
  assert.equal(job.progress, null);
  assert.deepEqual(job.receipts ?? [], []);
});

test("TC-AP5b interrupt clears the emoji", async () => {
  const { core, reactions, worker } = harness();
  await core.handle(conversation("th-e2", { dedupeId: "m-e2", messageId: "M-e2", text: "hello" }));
  await tick(40);
  const job = Object.values(core.state.jobs).find(
    (j) => j.key === "th-e2" && j.status === "running",
  );
  assert.ok(job);
  core.cancel(job.key, "stop");
  worker.emit({ type: "agent_settled", aborted: true });
  await tick(80);
  assert.ok(
    reactions.some((r) => r.op === "remove" && r.name === PROGRESS_EMOJI && r.messageId === "M-e2"),
  );
});

test("TC-AP11 a queued message gets its emoji before it starts, and cancel clears it", async () => {
  const { core, reactions } = harness({ steerable: false });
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
  assert.ok(
    reactions.some((r) => r.op === "add" && r.messageId === "M-q2"),
    "queued message already has its emoji",
  );

  await core.cancelJob({ job: second.id });
  await tick(40);
  assert.ok(
    reactions.some((r) => r.op === "remove" && r.messageId === "M-q2"),
    "queued cancel removes it",
  );
});

test("TC-AP11b a backlog rejection never adds an emoji", async () => {
  const { core, reactions } = harness({ maxWorkers: 0, backlogLimit: 2 });
  const base = conversation("th-b");
  await core.handle({ ...base, dedupeId: "m-b1", messageId: "M-b1", text: "first" });
  await tick(40);
  assert.ok(reactions.some((r) => r.op === "add" && r.messageId === "M-b1"));

  const result = await core.handle({
    ...base,
    dedupeId: "m-b2",
    messageId: "M-b2",
    text: "second",
  });
  await tick(40);
  assert.equal(result, "backlog");
  assert.equal(
    reactions.some((r) => r.op === "add" && r.messageId === "M-b2"),
    false,
  );
  const failed = Object.values(core.state.jobs).find((j) => j.inbound?.messageId === "M-b2");
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "queue-backlog");
});

test("TC-AP11c a delayed progress reaction is still removed when the turn finishes first", async () => {
  const { core, reactions, worker } = harness({ progressDelay: 80 });
  await core.handle(
    conversation("th-fast", { dedupeId: "m-f1", messageId: "M-f1", text: "quick" }),
  );
  await tick(10);
  worker.emit({ type: "turn_start" });
  await tick(5);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(200);
  assert.ok(
    reactions.some((r) => r.op === "add" && r.name === PROGRESS_EMOJI),
    "progress added",
  );
  assert.ok(
    reactions.some((r) => r.op === "remove" && r.name === PROGRESS_EMOJI),
    "progress removed after the delayed add",
  );
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-fast");
  assert.equal(job.progress, null);
});

test("TC-AP11e the prompt is not blocked by a slow reaction", async () => {
  const { core, reactions, worker } = harness({ progressDelay: 200 });
  await core.handle(conversation("th-p", { dedupeId: "m-p1", messageId: "M-p1", text: "go" }));
  await tick(10);
  assert.equal(worker.prompts.length, 1, "prompt reached the worker before the reaction resolved");
  assert.equal(reactions.length, 0, "the reaction is still pending");
  await tick(250);
  assert.ok(reactions.some((r) => r.op === "add" && r.messageId === "M-p1"));

  worker.emit({ type: "agent_settled", aborted: false });
  await tick(50);
});

test("TC-AP11d a steer message gets the same emoji and is cleared with the turn", async () => {
  const { core, reactions, worker } = harness({ steerable: true });
  const base = conversation("th-s");
  await core.handle({ ...base, dedupeId: "m-s1", messageId: "M-s1", text: "first" });
  await tick(40);
  await core.handle({ ...base, dedupeId: "m-s2", messageId: "M-s2", text: "steer" });
  await tick(40);
  assert.ok(
    reactions.some((r) => r.op === "add" && r.messageId === "M-s1" && r.name === PROGRESS_EMOJI),
  );
  assert.ok(
    reactions.some((r) => r.op === "add" && r.messageId === "M-s2" && r.name === PROGRESS_EMOJI),
  );
  assert.deepEqual(
    reactions.filter((r) => r.op === "remove").map((r) => r.messageId),
    ["M-s1"],
  );
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-s");
  assert.equal(job.steers?.[0]?.messageId, "M-s2");

  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(80);
  assert.ok(reactions.some((r) => r.op === "remove" && r.messageId === "M-s1"));
  assert.ok(reactions.some((r) => r.op === "remove" && r.messageId === "M-s2"));
});

function liveMarks(reactions) {
  const live = new Set();
  for (const r of reactions) {
    if (r.op === "add") live.add(r.messageId);
    else live.delete(r.messageId);
  }
  return [...live];
}

test("TC-AP41 consecutive steers keep one emoji on the newest message", async () => {
  const { core, reactions, worker } = harness({ steerable: true });
  const base = conversation("th-m");
  await core.handle({ ...base, dedupeId: "m-m1", messageId: "M-m1", text: "first" });
  await tick(40);
  assert.deepEqual(liveMarks(reactions), ["M-m1"]);
  await core.handle({ ...base, dedupeId: "m-m2", messageId: "M-m2", text: "second" });
  await tick(40);
  assert.deepEqual(liveMarks(reactions), ["M-m2"]);
  await core.handle({ ...base, dedupeId: "m-m3", messageId: "M-m3", text: "third" });
  await tick(40);
  assert.deepEqual(liveMarks(reactions), ["M-m3"]);
  const jobs = Object.values(core.state.jobs).filter((j) => j.key === "th-m");
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].steers.length, 2);
  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(80);
  assert.deepEqual(liveMarks(reactions), []);
});

test("TC-AP42 a refused steer leaves the emoji on the running message", async () => {
  const { core, reactions } = harness({ steerable: false });
  const base = conversation("th-r");
  await core.handle({ ...base, dedupeId: "m-r1", messageId: "M-r1", text: "first" });
  await tick(40);
  await core.handle({ ...base, dedupeId: "m-r2", messageId: "M-r2", text: "second" });
  await tick(40);
  assert.ok(liveMarks(reactions).includes("M-r1"));
});

test("TC-AP43 an interject that replaces the turn also leaves one emoji on the newest message", async () => {
  const { core, reactions, worker } = harness({ steerable: false });
  worker.steerMode = "none";
  worker.abort = async () => {
    worker.emit({ type: "agent_settled", aborted: true });
    return { ok: true };
  };
  const base = conversation("th-i");
  await core.handle({ ...base, dedupeId: "m-i1", messageId: "M-i1", text: "first" });
  await tick(40);
  await core.handle({ ...base, dedupeId: "m-i2", messageId: "M-i2", text: "second" });
  await tick(80);
  assert.deepEqual(liveMarks(reactions), ["M-i2"]);
});
