import test from "node:test";
import assert from "node:assert/strict";
import { adapterSurface } from "./fixtures/adapter-surface.ts";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { createCore } from "../src/wire.ts";
import { writeJsonAtomic } from "../src/infra/fs/json.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { seedState, wrapCoreWithState, emptyState } from "./fixtures/db-state.ts";
import { createRoundHistoryRepository } from "../src/adapters/persistence/round-history.ts";
import { loopDueAt, LOOP_ROUNDS_PER_HOUR } from "../src/domain/loops/schedule.ts";
import { cronNext, parseCron } from "../src/domain/loops/cron.ts";
import { workerFromChild } from "./fixtures/rpc-stub.ts";
import { seedPromptTree } from "./fixtures/prompts-seed.ts";

function fakeChild({ stdout = "round output", code = 0 } = {}) {
  const child = new EventEmitter();
  child.pid = 999999;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    if (stdout) child.stdout.emit("data", stdout);
    child.emit("close", code);
  });
  return child;
}

function controllableWorker() {
  const listeners = new Set();
  const worker = {
    mode: "rpc",
    pid: 424243,
    prompts: [],
    exited: () => false,
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onExit() {
      return () => {};
    },
    async state() {
      return { sessionId: "ses-loop" };
    },
    async command() {
      return {};
    },
    async prompt(text) {
      worker.prompts.push(typeof text === "string" ? text : String(text?.text ?? ""));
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

function harness({
  state,
  adapterOverrides = {},
  spawn = () => fakeChild(),
  sections = true,
  worker = null,
  noticeChannel = null,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-loop-"));
  const sessionsDir = join(dir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const promptsDir = join(dir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  if (sections) {
    seedPromptTree(promptsDir, {
      message: "CONV MSG={{text}}",
      identity: "COMMON",
      notice: "NOTICE {{notice_id}}",
    });
  }
  const configDir = join(dir, ".config/agent-relay");
  const config = {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    promptsDir,
    uploadsDir: join(configDir, "uploads"),
    loopHistoryDir: join(configDir, "loops"),
    cli: "agent-relay",
    readEnv: () => ({}),
    envFile: (name) => join(configDir, name),
    commandDir: () => join(configDir, "relay-fake.cmd"),
  };
  const seeded = { ...emptyState(), ...state };
  for (const loop of Object.values(seeded.loops ?? {})) {
    if (!String(loop?.prompt ?? "").trim()) continue;
    const file = join(configDir, "prompts", "loops", loop.id, "prompt.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${loop.prompt}\n`);
  }
  const db = openStateDb(":memory:");
  seedState(db, seeded);
  const replies = [];
  const adapter = {
    ...adapterSurface(),
    name: "fake",
    chunkLimit: 4000,
    timeoutMs: 1000,
    maxWorkers: 2,
    queueDepth: 1,
    worker: "stub",
    piBin: "/bin/true",
    surface: "this session",
    sessionFor: (key) => `fs-${key}`,
    reply: async (ctx, text) => {
      const messageId = `m-${replies.length + 1}`;
      replies.push({
        key: ctx.key,
        text,
        messageId,
        channel: ctx.channel,
        replyTo: ctx.replyTo,
        botId: ctx.botId,
      });
      return { messageId };
    },
    postNotice: async (text) => {
      const messageId = `n-${replies.length + 1}`;
      replies.push({ key: "notice", text, messageId, channel: noticeChannel });
      return { messageId, ...(noticeChannel ? { channel: noticeChannel } : {}) };
    },
    ...adapterOverrides,
  };
  const logs = [];
  const spawned = [];
  const core = wrapCoreWithState(
    createCore({
      adapter,
      config,
      deps: {
        workerFactory: (options = {}) => {
          if (worker) return worker;
          const created = workerFromChild(spawn(), options);
          spawned.push(created);
          return created;
        },
        log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
        db,
      },
    }),
    db,
  );
  return {
    core,
    adapter,
    replies,
    logs,
    dir,
    config,
    db,
    prompts: () => spawned.flatMap((worker) => worker.prompts),
  };
}

const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

const agoMinutes = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

function seededLoop(overrides = {}) {
  return {
    id: "loop-slack-1",
    prompt: "check whether my open PRs have failed CI",
    cron: "*/10 * * * *",
    state: "armed",
    createdAt: agoMinutes(60),
    createdBy: "k",
    lastRunAt: null,
    lastRunId: null,
    lastRound: 0,
    lastMessageId: null,
    lastOutcome: null,
    lastSkipAt: null,
    failStreak: 0,
    ...overrides,
  };
}

test("TC-LR1 a due loop starts a round in a fresh session and posts it to the channel", async () => {
  const { core, replies } = harness({ state: { loops: { "loop-slack-1": seededLoop() } } });
  assert.equal(await core.startDueLoops(), 1);
  await settle();
  const job = Object.values(core.state.jobs).find((item) => item.kind === "loop");
  assert.ok(job);
  assert.equal(job.key, "loop-slack-1-r1");
  assert.equal(job.session, "fs-loop-slack-1-r1");
  assert.equal(core.state.loops["loop-slack-1"].lastRound, 1);
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "ok");
  assert.equal(replies.length, 1);
  assert.equal(replies[0].key, "notice");
  assert.equal(replies[0].text, "loop-slack-1 · round 1\nround output");
  const notice = core.state.notices[Object.keys(core.state.notices)[0]];
  assert.equal(notice.messageId, replies[0].messageId);
  assert.equal(notice.reply, undefined, "a result notice is a handover, not a resumed round");
  assert.match(notice.text, /round output/, "a notice keeps the delivered body");
  assert.equal(core.state.loops["loop-slack-1"].lastMessageId, replies[0].messageId);
});

test("TC-GR1 a loop round goes to the loop group and records the channel it landed in", async () => {
  const seen = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, "loop");
  assert.equal(core.state.convs["loop-slack-1-r1"].channel, "CLOOP");
});

test("TC-GR2 a reply to the round returns to the group recorded on the conversation", async () => {
  const seen = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text, channel: ctx.channel });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  await core.handle({
    key: "loop-slack-1-r1",
    session: "fs-loop-slack-1-r1",
    dedupeId: "wake-1",
    authorId: "u-ok",
    text: "continue",
    channel: null,
  });
  await settle();
  const reply = replies.find((item) => item.key === "loop-slack-1-r1");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CLOOP");
});

test("TC-LR32 a loop round auto-wake settles into the round's first message thread", async () => {
  const worker = controllableWorker();
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop({ botId: "pi" }) } },
    worker,
    noticeChannel: "CLOOP",
  });
  await core.startDueLoops();
  await settle();
  worker.emit({ type: "turn_start" });
  worker.emit({ type: "turn_settled", text: "round output", stopReason: "stop", aborted: false });
  await settle();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].messageId, "n-1");
  worker.emit({ type: "turn_start" });
  worker.emit({
    type: "turn_settled",
    text: "bg task finished",
    stopReason: "stop",
    aborted: false,
  });
  await settle();
  const wake = replies.find((item) => item.text === "bg task finished");
  assert.ok(wake, `expected loop auto-wake reply, got ${JSON.stringify(replies)}`);
  assert.equal(wake.key, "loop-slack-1-r1");
  assert.equal(wake.channel, "CLOOP");
  assert.equal(wake.replyTo, "n-1");
  assert.equal(wake.botId, "pi");
});

test("TC-LR2 the round prompt points at the loop prompt file and never the previous output", async () => {
  const { core, adapter, prompts } = harness({
    state: {
      loops: {
        "loop-slack-1": seededLoop({
          lastRound: 4,
          lastRunId: "loop-slack-1-r4",
          lastRunAt: agoMinutes(30),
          lastOutcome: "ok",
        }),
      },
    },
    spawn: () => fakeChild({ stdout: "second round output" }),
  });
  await core.startDueLoops();
  await settle();
  assert.equal(prompts().length, 1);
  assert.match(prompts()[0], /prompt: .*loop-slack-1\/prompt\.md/);
  assert.doesNotMatch(prompts()[0], /second round output/);
  assert.equal(core.state.convs["loop-slack-1-r5"].session, "fs-loop-slack-1-r5");
  assert.equal(typeof adapter.sessionFor, "function");
});

test("TC-LR3 replying to a round message starts a new conversation on the notice thread", async () => {
  const { core, replies } = harness({ state: { loops: { "loop-slack-1": seededLoop() } } });
  await core.startDueLoops();
  await settle();
  assert.equal(replies.length, 1);
  const roundJob = Object.values(core.state.jobs).find((item) => item.kind === "loop");
  await core.handle({
    key: "t-other-thread",
    session: "fs-t-other-thread",
    dedupeId: "reply-1",
    authorId: "u-ok",
    text: "was that stuck PR retried?",
    channel: "c1",
    replyIds: [replies[0].messageId],
  });
  await settle();
  const replyJob = Object.values(core.state.jobs).find(
    (item) => item.inbound?.dedupeId === "reply-1",
  );
  assert.ok(replyJob, "the reply became a job");
  assert.equal(replyJob.key, "t-other-thread", "the reply joins the notice thread, not the round");
  assert.equal(replyJob.session, "fs-t-other-thread");
  assert.notEqual(replyJob.session, roundJob.session);
  assert.equal(replyJob.kind, "conversation");
  assert.equal(
    replyJob.noticeId,
    Object.keys(core.state.notices)[0],
    "the notice stays as context",
  );
});

test("TC-LR4 a round still running keeps the next tick from starting another one", async () => {
  const hanging = () => {
    const child = new EventEmitter();
    child.pid = 999999;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    return child;
  };
  const { core } = harness({ state: { loops: { "loop-slack-1": seededLoop() } }, spawn: hanging });
  core.state.loops["loop-slack-1"].lastRunAt = agoMinutes(30);
  const started = await core.startDueLoops();
  assert.equal(started, 1);
  core.state.loops["loop-slack-1"].lastRunAt = agoMinutes(30);
  const second = await core.startDueLoops();
  assert.equal(second, 0);
  assert.ok(core.state.loops["loop-slack-1"].lastSkipAt, "the dropped trigger is recorded");
  assert.equal(Object.values(core.state.jobs).filter((job) => job.kind === "loop").length, 1);
});

test("TC-LR5 three failed rounds pause the loop and raise one notice", async () => {
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () => fakeChild({ stdout: "boom", code: 1 }),
  });
  for (let round = 0; round < 3; round += 1) {
    core.state.loops["loop-slack-1"].lastRunAt = agoMinutes(30);
    await core.startDueLoops();
    await settle();
  }
  const loop = core.state.loops["loop-slack-1"];
  assert.equal(loop.failStreak, 3);
  assert.equal(loop.state, "paused");
  const pauseNotices = Object.values(core.state.notices).filter(
    (notice) => notice.code === "N2001",
  );
  assert.equal(pauseNotices.length, 1);
  assert.match(pauseNotices[0].text, /^N2001:.* Loop paused\nloop-slack-1$/m);
});

test("TC-LR6 a round whose notice has no message id is failed and never bound", async () => {
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: { postNotice: async () => ({}) },
  });
  await core.startDueLoops();
  await settle();
  const loop = core.state.loops["loop-slack-1"];
  assert.equal(loop.lastOutcome, "failed");
  assert.equal(loop.failStreak, 1);
  assert.equal(loop.lastMessageId, null);
});

test("TC-LR7 the hourly round budget skips the tick and warns once", async () => {
  const stamps = Array.from({ length: 20 }, () => agoMinutes(5));
  const { core, replies } = harness({
    state: {
      loops: { "loop-slack-1": seededLoop() },
      meta: { schemaVersion: 3, jobSeq: 0, noticeSeq: 0, loopRoundStamps: stamps },
    },
  });
  assert.equal(await core.startDueLoops(), 0);
  assert.equal(core.state.loops["loop-slack-1"].lastRound, 0);
  await settle();
  assert.equal(replies.filter((item) => item.key === "notice").length, 1);
});

test("TC-LR8 a delivered round binds its message to the conversation and opens no thread", async () => {
  const calls = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      openRoundThread: async (args) => (calls.push(args), { thread: "t-9", key: args.key }),
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(calls.length, 0, "a round stays at the channel top; nothing opens a thread");
  assert.equal(
    core.state.convs["loop-slack-1-r1"].messageId,
    "n-1",
    "the round's message id is the conversation's bound message",
  );
});

test("TC-LR9 loop commands start a manual round and push the anchor", async () => {
  const { core, config } = harness({
    state: { loops: { "loop-slack-1": seededLoop({ lastRunAt: new Date().toISOString() }) } },
  });
  mkdirSync(config.commandDir(), { recursive: true });
  writeJsonAtomic(join(config.commandDir(), "1.json"), {
    op: "loop-run",
    id: "loop-slack-1",
    at: new Date().toISOString(),
  });
  await core.drainCommands();
  await settle();
  const job = Object.values(core.state.jobs).find((item) => item.kind === "loop");
  assert.ok(job);
  assert.equal(job.loop.trigger, "manual");

  assert.equal(
    core.state.loops["loop-slack-1"].lastRunAt !== null,
    true,
    "a manual round moves the anchor",
  );
  assert.equal(
    core.state.loops["loop-slack-1"].state,
    "armed",
    "a manual round keeps the loop armed",
  );
});

test("TC-LR10 an empty loop prompt template fails the round instead of spawning a blind worker", async () => {
  let spawned = 0;
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    sections: false,
    spawn: () => ((spawned += 1), fakeChild()),
  });
  await core.startDueLoops();
  await settle();
  const job = Object.values(core.state.jobs).find((item) => item.kind === "loop");
  assert.equal(spawned, 0);
  assert.equal(job.status, "failed");
  assert.equal(job.error, "empty-prompt");
});

test("TC-LR11 the command envelope timestamp never becomes the loop's own schedule", async () => {
  const { core, config } = harness({ state: { loops: {} } });
  const promptFile = join(config.configDir, "prompts", "loops", "loop-slack-2", "prompt.md");
  mkdirSync(dirname(promptFile), { recursive: true });
  writeFileSync(promptFile, "check CI\n");
  mkdirSync(config.commandDir(), { recursive: true });
  writeJsonAtomic(join(config.commandDir(), "2.json"), {
    op: "loop-create",
    id: "loop-slack-2",
    prompt: "",
    promptFile,
    cron: "*/10 * * * *",
    botId: "pi",
    at: new Date().toISOString(),
  });
  await core.drainCommands();
  const created = core.state.loops["loop-slack-2"];
  assert.ok(created, "the loop was created");
  assert.equal(created.cron, "*/10 * * * *");
  assert.equal(created.every, undefined);
  assert.equal(created.at, undefined);

  const promptFile3 = join(config.configDir, "prompts", "loops", "loop-slack-3", "prompt.md");
  mkdirSync(dirname(promptFile3), { recursive: true });
  writeFileSync(promptFile3, "old record\n");
  writeJsonAtomic(join(config.commandDir(), "3.json"), {
    op: "loop-create",
    id: "loop-slack-3",
    prompt: "",
    promptFile: promptFile3,
    botId: "pi",
    at: new Date().toISOString(),
  });
  await core.drainCommands();
  assert.equal(core.state.loops["loop-slack-3"], undefined, "a loop without cron is refused");
});

test("TC-EQ3 a loop round that stops on rate_limit is a failed round, not a quiet one", async () => {
  const child = Object.assign(fakeChild({ stdout: "" }), { settleStopReason: "rate_limit" });
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () => child,
  });
  await core.startDueLoops();
  await settle();
  const loop = core.state.loops["loop-slack-1"];
  assert.equal(loop.lastOutcome, "failed");
  assert.equal(loop.failStreak, 1, "a spent quota counts against the loop, so three pause it");
  assert.equal(replies.length, 1, "one notice, in the system group");
  assert.match(replies[0].text, /^E3003:.* Quota is exhausted/);
  assert.equal(replies[0].key, "notice");
});

test("TC-LR12 a NOOP round posts nothing and still counts as a healthy round", async () => {
  const { core, replies, db } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () => fakeChild({ stdout: "NOOP" }),
  });
  await core.startDueLoops();
  await settle();
  const loop = core.state.loops["loop-slack-1"];
  assert.equal(replies.length, 0, `no message for a quiet round, got ${JSON.stringify(replies)}`);
  assert.equal(loop.lastOutcome, "noop");
  assert.equal(loop.lastMessageId, null);
  assert.equal(loop.failStreak, 0);
  const rounds = createRoundHistoryRepository(db).listRounds("loop-slack-1");
  assert.equal(rounds[0].outcome, "noop");
});

test("TC-LR13 an empty round is quiet too, but a NOOP inside a body posts as text", async () => {
  const quiet = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () => fakeChild({ stdout: "   " }),
  });
  await quiet.core.startDueLoops();
  await settle();
  assert.equal(quiet.replies.length, 0);
  assert.equal(quiet.core.state.loops["loop-slack-1"].lastOutcome, "noop");

  const loud = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () =>
      fakeChild({
        stdout: "2 PRs failed today\nthe report mentions NOOP mid-body\nretrying tomorrow",
      }),
  });
  await loud.core.startDueLoops();
  await settle();
  assert.equal(
    loud.replies.length,
    1,
    `a NOOP inside a body that does not end on the word is text: ${JSON.stringify(loud.replies)}`,
  );
  assert.equal(
    loud.replies[0].text,
    "loop-slack-1 · round 1\n2 PRs failed today\nthe report mentions NOOP mid-body\nretrying tomorrow",
  );
  assert.equal(loud.core.state.loops["loop-slack-1"].lastOutcome, "ok");
});

test("TC-GR1 a loop round goes to the loop group and records the channel it landed in", async () => {
  const seen = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, "loop");
  assert.equal(core.state.convs["loop-slack-1-r1"].channel, "CLOOP");
});

test("TC-GR2 a reply to the round returns to the group recorded on the conversation", async () => {
  const seen = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text, channel: ctx.channel });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  await core.handle({
    key: "loop-slack-1-r1",
    session: "fs-loop-slack-1-r1",
    dedupeId: "wake-1",
    authorId: "u-ok",
    text: "continue",
    channel: null,
  });
  await settle();
  const reply = replies.find((item) => item.key === "loop-slack-1-r1");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CLOOP");
});

test("TC-LR20 a body after a NOOP line posts as text", async () => {
  const loud = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () =>
      fakeChild({ stdout: "NOOP\nno candidates this round, only outputting a NOOP line." }),
  });
  await loud.core.startDueLoops();
  await settle();
  assert.equal(
    loud.replies.length,
    1,
    `the quiet word inside a body is text now: ${JSON.stringify(loud.replies)}`,
  );
  assert.equal(loud.core.state.loops["loop-slack-1"].lastOutcome, "ok");
});

test("TC-GR1 a loop round goes to the loop group and records the channel it landed in", async () => {
  const seen = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, "loop");
  assert.equal(core.state.convs["loop-slack-1-r1"].channel, "CLOOP");
});

test("TC-GR2 a reply to the round returns to the group recorded on the conversation", async () => {
  const seen = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text, channel: ctx.channel });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  await core.handle({
    key: "loop-slack-1-r1",
    session: "fs-loop-slack-1-r1",
    dedupeId: "wake-1",
    authorId: "u-ok",
    text: "continue",
    channel: null,
  });
  await settle();
  const reply = replies.find((item) => item.key === "loop-slack-1-r1");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CLOOP");
});

test("TC-LR21 a NOOP wrapped in whitespace stays quiet", async () => {
  const quiet = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () => fakeChild({ stdout: "\n\n  NOOP  \n\n" }),
  });
  await quiet.core.startDueLoops();
  await settle();
  assert.equal(
    quiet.replies.length,
    0,
    `whitespace is not content: ${JSON.stringify(quiet.replies)}`,
  );
  assert.equal(quiet.core.state.loops["loop-slack-1"].lastOutcome, "noop");
});

test("TC-LR14 a cron round leaves the loop armed and schedules the next cron match", async () => {
  const { core, replies } = harness({
    state: {
      loops: { "loop-slack-1": seededLoop({ cron: "* * * * *", createdAt: agoMinutes(5) }) },
    },
  });
  assert.equal(await core.startDueLoops(), 1);
  await settle();
  assert.equal(replies.length, 1);
  const loop = core.state.loops["loop-slack-1"];
  assert.equal(loop.lastOutcome, "ok");
  assert.equal(loop.state, "armed", "a cron loop never becomes done");
  assert.equal(await core.startDueLoops(), 0, "the next match is in the future");
  const due = loopDueAt(loop);
  assert.ok(Number.isFinite(due));
  assert.equal(due % 60_000, 0, "the next round is scheduled on a whole minute");
  assert.ok(due > Date.now());
});

test("TC-LR15 loop-update replaces the cron expression and clears the dropped-trigger record", async () => {
  const { core, config } = harness({
    state: {
      loops: { "loop-slack-1": seededLoop({ cron: "10 * * * *", lastSkipAt: agoMinutes(5) }) },
    },
  });
  mkdirSync(config.commandDir(), { recursive: true });
  writeJsonAtomic(join(config.commandDir(), "10.json"), {
    op: "loop-update",
    id: "loop-slack-1",
    cron: "0 13 * * *",
    at: new Date().toISOString(),
  });
  await core.drainCommands();
  const switched = core.state.loops["loop-slack-1"];
  assert.equal(switched.cron, "0 13 * * *");
  assert.equal(
    switched.lastSkipAt,
    null,
    "a new expression anchors on the last run, not on a dropped trigger",
  );

  writeJsonAtomic(join(config.commandDir(), "11.json"), {
    op: "loop-update",
    id: "loop-slack-1",
    every: "2h",
    at: new Date().toISOString(),
  });
  await core.drainCommands();
  assert.equal(
    core.state.loops["loop-slack-1"].cron,
    "0 13 * * *",
    "an every update is refused, the expression stays",
  );
});

test("TC-LR28 loop-update moves the loop to another bot and the next round runs and records there", async () => {
  const bots = { pi: { botUser: "UPI" }, opencode: { botUser: "UOC" } };
  const { core, config, db } = harness({
    state: { loops: { "loop-slack-1": seededLoop({ botId: "pi", failStreak: 2, lastRound: 7 }) } },
    adapterOverrides: { bots },
  });
  mkdirSync(config.commandDir(), { recursive: true });
  writeJsonAtomic(join(config.commandDir(), "12.json"), {
    op: "loop-update",
    id: "loop-slack-1",
    botId: "opencode",
    at: new Date().toISOString(),
  });
  await core.drainCommands();
  const switched = core.state.loops["loop-slack-1"];
  assert.equal(switched.botId, "opencode");
  assert.equal(switched.lastRound, 7, "the switch is not a rebuild: the counter stays");
  assert.equal(switched.failStreak, 0, "a new bot does not inherit the old bot's failed rounds");

  assert.equal(await core.startDueLoops(), 1);
  await settle();
  const job = Object.values(core.state.jobs).find((item) => item.kind === "loop");
  assert.equal(job.loop.botId, "opencode");
  assert.equal(core.state.loops["loop-slack-1"].lastRound, 8);
  const round = createRoundHistoryRepository(db).listRounds("loop-slack-1")[0];
  assert.equal(round.bot, "opencode", "the round records who ran it");

  writeJsonAtomic(join(config.commandDir(), "13.json"), {
    op: "loop-update",
    id: "loop-slack-1",
    botId: "ghost",
    at: new Date().toISOString(),
  });
  await core.drainCommands();
  assert.equal(
    core.state.loops["loop-slack-1"].botId,
    "opencode",
    "a bot this platform never configured is refused",
  );
  const refused = JSON.parse(readFileSync(join(config.commandDir(), "13.json.result"), "utf8"));
  assert.equal(refused.refused, "unknown-bot");
});

test("TC-LR29 a round accepted before a bot switch never lands its failure on the new bot", async () => {
  const child = new EventEmitter();
  child.pid = 999998;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  const bots = { pi: { botUser: "UPI" }, opencode: { botUser: "UOC" } };
  const { core, config, db } = harness({
    state: { loops: { "loop-slack-1": seededLoop({ botId: "pi", lastRound: 4 }) } },
    adapterOverrides: { bots },
    spawn: () => child,
  });
  assert.equal(await core.startDueLoops(), 1, "the round is accepted under pi");
  mkdirSync(config.commandDir(), { recursive: true });
  writeJsonAtomic(join(config.commandDir(), "14.json"), {
    op: "loop-update",
    id: "loop-slack-1",
    botId: "opencode",
    at: new Date().toISOString(),
  });
  await core.drainCommands();
  assert.equal(
    core.state.loops["loop-slack-1"].botId,
    "opencode",
    "the switch landed while the round was in flight",
  );

  child.stdout.emit("data", "boom");
  child.emit("close", 1);
  await settle();
  const loop = core.state.loops["loop-slack-1"];
  assert.equal(loop.lastOutcome, "failed", "the round is recorded as the failure it was");
  assert.equal(
    loop.failStreak,
    0,
    "the failure stays on the bot that ran it, not on the one that replaced it",
  );
  assert.equal(loop.state, "armed", "an inherited failure never trips the pause");
  assert.equal(
    Object.values(core.state.notices).filter((notice) => notice.code === "N2001").length,
    0,
  );
  const round = createRoundHistoryRepository(db).listRounds("loop-slack-1")[0];
  assert.equal(round.bot, "pi", "the history names the bot that actually ran the round");
});

test("TC-LR30 a round answer's image reference is uploaded and stripped from the notice", async () => {
  const notices = [];
  const posted = [];
  let shot = null;
  const { core, dir } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () => fakeChild({ stdout: `report conclusion\n![](${shot})` }),
    adapterOverrides: {
      postNotice: async (text, options = {}) => {
        notices.push({ text, group: options.group });
        return { messageId: "n-1", channel: "CLOOP" };
      },
      postMedia: async (ctx, files) => {
        posted.push({ files, replyTo: ctx.replyTo, channel: ctx.channel });
        return { messageId: null, degraded: false };
      },
    },
  });
  shot = join(dir, "shot.png");
  writeFileSync(shot, "png");
  assert.equal(await core.startDueLoops(), 1);
  await settle();
  assert.equal(notices.length, 1);
  assert.doesNotMatch(
    notices[0].text,
    /!\[\]\(/,
    "the image reference is stripped from the notice body",
  );
  assert.match(notices[0].text, /report conclusion/, "the report body is delivered");
  assert.equal(notices[0].group, "loop", "the notice goes to the loop group");
  assert.equal(posted.length, 1, "the image is uploaded");
  assert.deepEqual(
    posted[0].files.map((file) => file.path),
    [shot],
  );
  assert.equal(posted[0].files[0].mime, "image/png");
  assert.equal(posted[0].replyTo, "n-1", "the image lands in the notice's thread");
  assert.equal(posted[0].channel, "CLOOP");
  const job = Object.values(core.state.jobs).find((item) => item.kind === "loop");
  assert.deepEqual(
    job.parts.map((part) => part.kind ?? "text"),
    ["text", "media"],
  );
});

test("TC-LR31 a round answer's video and PDF references upload with their mime", async () => {
  const notices = [];
  const posted = [];
  let clip = null;
  let report = null;
  const { core, dir } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () => fakeChild({ stdout: `report conclusion\n![](${clip})\n![](${report})` }),
    adapterOverrides: {
      postNotice: async (text, options = {}) => {
        notices.push({ text, group: options.group });
        return { messageId: "n-1", channel: "CLOOP" };
      },
      postMedia: async (ctx, files) => {
        posted.push({ files, replyTo: ctx.replyTo, channel: ctx.channel });
        return { messageId: null, degraded: false };
      },
    },
  });
  clip = join(dir, "clip.mp4");
  report = join(dir, "report.pdf");
  writeFileSync(clip, "mp4");
  writeFileSync(report, "pdf");
  assert.equal(await core.startDueLoops(), 1);
  await settle();
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0].text, /!\[\]\(/);
  assert.match(notices[0].text, /report conclusion/);
  assert.equal(posted.length, 1);
  assert.deepEqual(
    posted[0].files.map((file) => [file.name, file.mime]),
    [
      ["clip.mp4", "video/mp4"],
      ["report.pdf", "application/pdf"],
    ],
  );
  assert.equal(posted[0].replyTo, "n-1");
  const job = Object.values(core.state.jobs).find((item) => item.kind === "loop");
  assert.deepEqual(
    job.parts.map((part) => part.kind ?? "text"),
    ["text", "media"],
  );
});

test("TC-LR16 a cron loop catches up exactly once after a long stop and does not fire while busy", async () => {
  const hanging = () => {
    const child = new EventEmitter();
    child.pid = 999999;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    return child;
  };
  const busy = harness({
    state: {
      loops: { "loop-slack-1": seededLoop({ cron: "* * * * *", createdAt: agoMinutes(5) }) },
    },
    spawn: hanging,
  });
  assert.equal(await busy.core.startDueLoops(), 1);
  const anchor = agoMinutes(30);
  busy.core.state.loops["loop-slack-1"].lastRunAt = anchor;
  assert.equal(await busy.core.startDueLoops(), 0, "the previous round is still in flight");
  assert.equal(
    busy.core.state.loops["loop-slack-1"].lastRunAt,
    anchor,
    "a skipped tick never moves the anchor",
  );

  const stopped = harness({
    state: {
      loops: {
        "loop-slack-1": seededLoop({ cron: "* * * * *", createdAt: agoMinutes(3 * 24 * 60) }),
      },
    },
  });
  assert.equal(await stopped.core.startDueLoops(), 1);
  await settle();
  assert.equal(
    await stopped.core.startDueLoops(),
    0,
    "three days of missed minutes still start one round",
  );
  assert.equal(createRoundHistoryRepository(stopped.db).listRounds("loop-slack-1").length, 1);
});

test("TC-LR17 a dense cron expression stays under the hourly round budget", () => {
  const parsed = parseCron("*/5 * * * *");
  const start = Date.parse("2026-11-07T00:00:00+08:00");
  let at = start;
  let count = 0;
  while ((at = cronNext(parsed, at)) <= start + 3_600_000) count += 1;
  assert.equal(count, 12);
  assert.ok(count < LOOP_ROUNDS_PER_HOUR);
});

test("TC-LR18 a file-backed loop points each round at its prompt file", async () => {
  const { core, prompts, config } = harness({
    state: { loops: { "loop-slack-1": seededLoop({ prompt: "" }) } },
    spawn: () => fakeChild({ stdout: "NOOP" }),
  });
  const file = join(config.configDir, "prompts", "loops", "loop-slack-1", "prompt.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "first version rules");
  await core.startDueLoops();
  await settle();
  assert.equal(prompts().length, 1);
  assert.match(prompts()[0], /prompt: .*loop-slack-1\/prompt\.md/);

  writeFileSync(file, "second version rules");
  core.state.loops["loop-slack-1"].lastRunAt = agoMinutes(30);
  await core.startDueLoops();
  await settle();
  assert.equal(prompts().length, 2);
  assert.match(prompts()[1], /prompt: .*loop-slack-1\/prompt\.md/);
});

test("TC-LR19 an unreadable prompt file fails the round, posts nothing and counts towards the pause", async () => {
  const { core, replies, db } = harness({
    state: { loops: { "loop-slack-1": seededLoop({ prompt: "" }) } },
  });
  await core.startDueLoops();
  await settle();
  const round = Object.values(core.state.jobs).find((item) => item.kind === "loop");
  assert.ok(round);
  assert.equal(round.status, "failed");
  assert.equal(round.error, "prompt-unreadable");
  assert.equal(replies.length, 0, "a failed prompt resolution posts nothing");
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "failed");
  assert.equal(core.state.loops["loop-slack-1"].failStreak, 1);
  const rounds = createRoundHistoryRepository(db).listRounds("loop-slack-1");
  assert.equal(rounds[0].outcome, "failed");
  assert.equal(rounds[0].error, "prompt-unreadable");
});

test("TC-GR1 a loop round goes to the loop group and records the channel it landed in", async () => {
  const seen = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, "loop");
  assert.equal(core.state.convs["loop-slack-1-r1"].channel, "CLOOP");
});

test("TC-GR2 a reply to the round returns to the group recorded on the conversation", async () => {
  const seen = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text, channel: ctx.channel });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  await core.handle({
    key: "loop-slack-1-r1",
    session: "fs-loop-slack-1-r1",
    dedupeId: "wake-1",
    authorId: "u-ok",
    text: "continue",
    channel: null,
  });
  await settle();
  const reply = replies.find((item) => item.key === "loop-slack-1-r1");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CLOOP");
});

test("TC-LR22 the delivered header names the loop by its title, and the header alone", async () => {
  const calls = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop({ title: "daily briefing" }) } },
    adapterOverrides: {
      openRoundThread: async (args) => (calls.push(args), { thread: "t-9", key: args.key }),
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, "daily briefing · round 1\nround output");
  assert.equal(calls.length, 0, "the header no longer names a thread");

  const cleared = harness({ state: { loops: { "loop-slack-1": seededLoop({ title: null }) } } });
  await cleared.core.startDueLoops();
  await settle();
  assert.equal(
    cleared.replies[0].text,
    "loop-slack-1 · round 1\nround output",
    "no title falls back to the id",
  );
});

test("TC-GR1 a loop round goes to the loop group and records the channel it landed in", async () => {
  const seen = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, "loop");
  assert.equal(core.state.convs["loop-slack-1-r1"].channel, "CLOOP");
});

test("TC-GR2 a reply to the round returns to the group recorded on the conversation", async () => {
  const seen = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text, channel: ctx.channel });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  await core.handle({
    key: "loop-slack-1-r1",
    session: "fs-loop-slack-1-r1",
    dedupeId: "wake-1",
    authorId: "u-ok",
    text: "continue",
    channel: null,
  });
  await settle();
  const reply = replies.find((item) => item.key === "loop-slack-1-r1");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CLOOP");
});

test("TC-LR23 a loop stored without a cron expression is paused once at boot, never left silently dead", async () => {
  const { core } = harness({
    state: {
      loops: {
        "loop-slack-1": seededLoop({ cron: null, every: "30m", lastRunAt: agoMinutes(30) }),
      },
    },
  });
  assert.equal(await core.startDueLoops(), 0, "an unreadable schedule never fires");
  await core.recover();
  await settle();
  const loop = core.state.loops["loop-slack-1"];
  assert.equal(loop.state, "paused");
  const told = Object.values(core.state.notices).filter((notice) => notice.code === "N2001");
  assert.equal(told.length, 1, "one notice tells the owner why the loop stopped");
  assert.match(told[0].text, /^N2001:.* Loop paused\nloop-slack-1$/m);

  await core.recover();
  await settle();
  const again = Object.values(core.state.notices).filter((notice) => notice.code === "N2001");
  assert.equal(again.length, 1, "a restart does not repeat the notice");
});

test("TC-GR1 a loop round goes to the loop group and records the channel it landed in", async () => {
  const seen = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, "loop");
  assert.equal(core.state.convs["loop-slack-1-r1"].channel, "CLOOP");
});

test("TC-GR2 a reply to the round returns to the group recorded on the conversation", async () => {
  const seen = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text, channel: ctx.channel });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  await core.handle({
    key: "loop-slack-1-r1",
    session: "fs-loop-slack-1-r1",
    dedupeId: "wake-1",
    authorId: "u-ok",
    text: "continue",
    channel: null,
  });
  await settle();
  const reply = replies.find((item) => item.key === "loop-slack-1-r1");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CLOOP");
});

test("TC-LR23b the hourly round limit posts N2002 with the skipped loop's id", async () => {
  const stamps = Array.from({ length: LOOP_ROUNDS_PER_HOUR }, () => new Date().toISOString());
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() }, meta: { loopRoundStamps: stamps } },
  });
  assert.equal(await core.startDueLoops(), 0, "a throttled trigger starts no round");
  await settle();
  const notice = replies.find((item) => item.key === "notice");
  assert.ok(notice);
  assert.match(notice.text, /^N2002:.* Loop hit rate limit$/m);
  assert.match(notice.text, /^loop-slack-1$/m);
});

test("TC-LR24 prose that contains the word posts as text", async () => {
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () => fakeChild({ stdout: "no candidates this round, only outputting a NOOP line." }),
  });
  await core.startDueLoops();
  await settle();
  assert.equal(
    replies.length,
    1,
    `prose containing the word is text now: ${JSON.stringify(replies)}`,
  );
  assert.equal(
    replies[0].text,
    "loop-slack-1 · round 1\nno candidates this round, only outputting a NOOP line.",
  );
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "ok");
});

test("TC-GR1 a loop round goes to the loop group and records the channel it landed in", async () => {
  const seen = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, "loop");
  assert.equal(core.state.convs["loop-slack-1-r1"].channel, "CLOOP");
});

test("TC-GR2 a reply to the round returns to the group recorded on the conversation", async () => {
  const seen = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text, channel: ctx.channel });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  await core.handle({
    key: "loop-slack-1-r1",
    session: "fs-loop-slack-1-r1",
    dedupeId: "wake-1",
    authorId: "u-ok",
    text: "continue",
    channel: null,
  });
  await settle();
  const reply = replies.find((item) => item.key === "loop-slack-1-r1");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CLOOP");
});

test("TC-LR25 a NOOP the model dressed up still reads as one word, so the round stays quiet", async () => {
  for (const raw of ["`NOOP`", "**NOOP**", "  noop  ", "_NOOP_", "``NOOP``"]) {
    const { core, replies } = harness({
      state: { loops: { "loop-slack-1": seededLoop() } },
      spawn: () => fakeChild({ stdout: raw }),
    });
    await core.startDueLoops();
    await settle();
    assert.equal(
      replies.length,
      0,
      `${JSON.stringify(raw)} is the quiet word: ${JSON.stringify(replies)}`,
    );
    assert.equal(
      core.state.loops["loop-slack-1"].lastOutcome,
      "noop",
      `${JSON.stringify(raw)} is a quiet round`,
    );
  }
});

test("TC-GR1 a loop round goes to the loop group and records the channel it landed in", async () => {
  const seen = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, "loop");
  assert.equal(core.state.convs["loop-slack-1-r1"].channel, "CLOOP");
});

test("TC-GR2 a reply to the round returns to the group recorded on the conversation", async () => {
  const seen = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text, channel: ctx.channel });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  await core.handle({
    key: "loop-slack-1-r1",
    session: "fs-loop-slack-1-r1",
    dedupeId: "wake-1",
    authorId: "u-ok",
    text: "continue",
    channel: null,
  });
  await settle();
  const reply = replies.find((item) => item.key === "loop-slack-1-r1");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CLOOP");
});

test("TC-LR26 prose above a trailing quiet-word line stays quiet with it", async () => {
  for (const raw of [
    "20 ledger entries, all six PRs awaiting re-review.\nNOOP",
    "17 packages all matched the ledger.\n\nNOOP",
    "nothing outstanding.\n`NOOP`",
  ]) {
    const { core, replies } = harness({
      state: { loops: { "loop-slack-1": seededLoop() } },
      spawn: () => fakeChild({ stdout: raw }),
    });
    await core.startDueLoops();
    await settle();
    assert.equal(
      replies.length,
      0,
      `${JSON.stringify(raw)} ends on the quiet word: ${JSON.stringify(replies)}`,
    );
    assert.equal(
      core.state.loops["loop-slack-1"].lastOutcome,
      "noop",
      `${JSON.stringify(raw)} is a quiet round`,
    );
    assert.equal(core.state.loops["loop-slack-1"].lastMessageId, null);
  }
});

test("TC-GR1 a loop round goes to the loop group and records the channel it landed in", async () => {
  const seen = [];
  const { core } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, "loop");
  assert.equal(core.state.convs["loop-slack-1-r1"].channel, "CLOOP");
});

test("TC-GR2 a reply to the round returns to the group recorded on the conversation", async () => {
  const seen = [];
  const { core, replies } = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    adapterOverrides: {
      postNotice: async (_text, options = {}) => {
        seen.push(options);
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text, channel: ctx.channel });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.startDueLoops();
  await settle();
  await core.handle({
    key: "loop-slack-1-r1",
    session: "fs-loop-slack-1-r1",
    dedupeId: "wake-1",
    authorId: "u-ok",
    text: "continue",
    channel: null,
  });
  await settle();
  const reply = replies.find((item) => item.key === "loop-slack-1-r1");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CLOOP");
});

test("TC-LR27 a marker-looking line is plain text, never a delivery signal", async () => {
  const marked = harness({
    state: { loops: { "loop-slack-1": seededLoop() } },
    spawn: () =>
      fakeChild({
        stdout:
          "check the ledger first\n[no output] stop=stop\nreview-fixer backend#1441 requested zce re-review",
      }),
  });
  await marked.core.startDueLoops();
  await settle();
  assert.equal(marked.replies.length, 1);
  assert.match(
    marked.replies[0].text,
    /\[no output\] stop=stop/,
    "the old marker is delivered as the model wrote it",
  );
  assert.match(marked.replies[0].text, /check the ledger first/);
});
