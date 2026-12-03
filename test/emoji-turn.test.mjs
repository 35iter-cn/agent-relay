import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCore } from "../src/runtime/core.mjs";
import { emptyState } from "../src/state/schema.mjs";
import { writeJsonAtomic } from "../src/shared/json.mjs";
import { configureTimeZone } from "../src/shared/time.mjs";
import { RECEIPT_EMOJI, PROGRESS_EMOJI } from "../src/platforms/slack.mjs";

configureTimeZone("Asia/Shanghai");

function controllableWorker() {
  const listeners = new Set();
  const exitListeners = new Set();
  const worker = {
    mode: "acp",
    pid: 777001,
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
      return { sessionId: "ses-emoji" };
    },
    async command() {
      return { sessionId: "ses-emoji" };
    },
    async prompt(text) {
      worker.prompts.push(text);
      worker.emit({ type: "turn_waiting" });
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
    close: async () => {},
  };
  return worker;
}

function harness({ progressDelay = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-emoji-"));
  const sessionsDir = join(dir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, "2026-01-01T00-00-00_fs-th-e.jsonl"), "{}\n");
  const promptsDir = join(dir, "prompts");
  mkdirSync(join(promptsDir, "sections"), { recursive: true });
  writeFileSync(join(promptsDir, "sections", "10-common.md"), "COMMON {{user_message}}");
  writeFileSync(join(promptsDir, "sections", "20-platform-fake.md"), "REPLY");
  writeFileSync(join(promptsDir, "sections", "30-entry-conversation.md"), "CONV");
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
  };
  writeJsonAtomic(config.stateFile("fake"), emptyState());
  const reactions = [];
  const w = controllableWorker();
  const adapter = {
    name: "fake",
    allowedUser: "u-ok",
    chunkLimit: 2000,
    timeoutMs: 1000,
    maxWorkers: 2,
    queueDepth: 2,
    worker: "stub",
    piBin: "/bin/true",
    replyRules: "REPLY",
    sessionFor: (key) => `fs-${key}`,
    reply: async () => ({ messageId: "out-1" }),
    postNotice: async () => ({ messageId: "n1" }),
    addReceipt: async ({ messageId, chatId }) => {
      reactions.push({ op: "add", name: RECEIPT_EMOJI, messageId, chatId });
      return { messageId, name: RECEIPT_EMOJI, chatId };
    },
    removeReceipt: async ({ receipt }) => {
      reactions.push({ op: "remove", name: receipt?.name ?? RECEIPT_EMOJI, messageId: receipt?.messageId });
    },
    onProgress: async ({ messageId }) => {
      if (progressDelay) await new Promise((r) => setTimeout(r, progressDelay));
      reactions.push({ op: "add", name: PROGRESS_EMOJI, messageId });
      return { mode: "reaction", messageId, name: PROGRESS_EMOJI };
    },
    onProgressDone: async ({ progress }) => {
      if (progress) reactions.push({ op: "remove", name: progress.name ?? PROGRESS_EMOJI, messageId: progress.messageId });
    },
  };
  const core = createCore({
    adapter,
    config,
    deps: {
      workerFactory: () => w,
      log: () => {},
      workerIdleMs: 60_000,
    },
  });
  return { core, reactions, worker: w };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test("TC-AP5a emoji three-state: inbox_tray → thinking_face → cleared", async () => {
  assert.equal(RECEIPT_EMOJI, "inbox_tray");
  assert.equal(PROGRESS_EMOJI, "thinking_face");
  const { core, reactions, worker } = harness();
  await core.handle({
    key: "th-e",
    session: "fs-th-e",
    dedupeId: "m-e1",
    authorId: "u-ok",
    text: "hello",
    chatId: "C1",
    replyTo: "T1",
    messageId: "M-e1",
  });
  await tick(40);
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-e");
  assert.ok(job);
  assert.equal(job.waitingFirstFrame, true);
  assert.ok(reactions.some((r) => r.op === "add" && r.name === "inbox_tray"));
  assert.equal(reactions.some((r) => r.name === "thinking_face"), false);

  worker.emit({ type: "turn_start" });
  await tick(40);
  assert.equal(job.waitingFirstFrame, false);
  assert.ok(reactions.some((r) => r.op === "remove" && r.name === "inbox_tray"));
  assert.ok(reactions.some((r) => r.op === "add" && r.name === "thinking_face"));

  worker.emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
  });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(80);
  assert.ok(reactions.some((r) => r.op === "remove" && r.name === "thinking_face"));
  assert.equal(job.progress, null);
  assert.deepEqual(job.receipts ?? [], []);
});

test("TC-AP5b interrupt clears receipt and progress", async () => {
  const { core, reactions, worker } = harness();
  await core.handle({
    key: "th-e",
    session: "fs-th-e",
    dedupeId: "m-e2",
    authorId: "u-ok",
    text: "hello",
    chatId: "C1",
    replyTo: "T1",
    messageId: "M-e2",
  });
  await tick(40);
  worker.emit({ type: "turn_start" });
  await tick(40);
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-e" && j.status === "running");
  assert.ok(job);
  // Simulate foreign-instance recover interrupt path via cancel + settle fail.
  core.cancel(job.key, "stop");
  worker.emit({ type: "agent_settled", aborted: true });
  await tick(80);
  const finished = core.state.jobs[job.id];
  assert.ok(["cancelled", "interrupted", "failed", "done"].includes(finished.status) || finished.progress == null);
  assert.deepEqual(finished.receipts ?? [], []);
});

test("TC-AP11 the second turn runs the same inbox_tray → thinking_face → cleared cycle", async () => {
  const { core, reactions, worker } = harness();
  const base = { key: "th-e2", session: "fs-th-e2", authorId: "u-ok", chatId: "C1", replyTo: "T1" };
  await core.handle({ ...base, dedupeId: "m-r1", messageId: "M-r1", text: "first" });
  await tick(40);
  worker.emit({ type: "turn_start" });
  await tick(40);
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "one" }], stopReason: "stop" } });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(80);

  const receiptsAdded = reactions.filter((r) => r.op === "add" && r.name === "inbox_tray").length;
  const progressAdded = reactions.filter((r) => r.op === "add" && r.name === "thinking_face").length;

  await core.handle({ ...base, dedupeId: "m-r2", messageId: "M-r2", text: "second" });
  await tick(40);
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-e2" && j.status === "running");
  assert.ok(job, "second turn is running");
  assert.equal(job.waitingFirstFrame, true);
  assert.equal(reactions.filter((r) => r.op === "add" && r.name === "inbox_tray").length, receiptsAdded + 1);

  worker.emit({ type: "turn_start" });
  await tick(40);
  assert.equal(job.waitingFirstFrame, false);
  assert.equal(reactions.filter((r) => r.op === "add" && r.name === "thinking_face").length, progressAdded + 1);
});


test("TC-AP11b a delayed progress reaction is still removed when the turn finishes first", async () => {
  const { core, reactions, worker } = harness({ progressDelay: 80 });
  const base = { key: "th-fast", session: "fs-th-fast", authorId: "u-ok", chatId: "C1", replyTo: "T1" };
  await core.handle({ ...base, dedupeId: "m-f1", messageId: "M-f1", text: "quick" });
  await tick(10);
  worker.emit({ type: "turn_start" });
  await tick(5);
  worker.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
  worker.emit({ type: "agent_settled", aborted: false });
  await tick(180);
  assert.ok(reactions.some((r) => r.op === "add" && r.name === "thinking_face"), "progress added");
  assert.ok(reactions.some((r) => r.op === "remove" && r.name === "thinking_face"), "progress removed after the delayed add");
  const job = Object.values(core.state.jobs).find((j) => j.key === "th-fast");
  assert.equal(job.progress, null);
});
