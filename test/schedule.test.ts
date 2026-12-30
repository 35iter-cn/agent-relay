import test from "node:test";
import assert from "node:assert/strict";
import { adapterSurface } from "./fixtures/adapter-surface.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { conversationIdForKey } from "../src/adapters/persistence/queries.ts";
import { ensureConversation, ensureThread } from "../src/adapters/persistence/write.ts";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore } from "../src/wire.ts";
import { PromptLibraryService } from "../src/application/services/prompt-library.ts";
import { createPromptStore } from "../src/adapters/persistence/prompt-files.ts";
import { pruneStateDb } from "../src/infra/sqlite/prune.ts";
import { createRepositories } from "../src/adapters/persistence/repositories.ts";
import { createJob } from "../src/domain/jobs/model.ts";
import { createPlatform as createSlack } from "../src/adapters/slack/platform.ts";
import { workerFromChild } from "./fixtures/rpc-stub.ts";
import { seedState, wrapCoreWithState, emptyState } from "./fixtures/db-state.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";
import { seedPromptTree } from "./fixtures/prompts-seed.ts";

function fakeChild({ stdout = "", code = 0 } = {}) {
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

function harness({
  state = emptyState(),
  spawn,
  sessions = ["th-1"],
  clock,
  rpc = false,
  deps = {},
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-schedule-"));
  // Transcripts sit where the resolver looks for them: pi's real layout under the relay's home.
  const sessionsDir = join(dir, ".pi/agent/sessions/proj");
  const promptsDir = join(dir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  const configDir = join(dir, ".config/agent-relay");
  for (const path of [sessionsDir, promptsDir, configDir]) mkdirSync(path, { recursive: true });
  for (const name of sessions) {
    const file = join(sessionsDir, `2026-01-01T00-00-00_${name}.jsonl`);
    writeFileSync(file, "{}\n");
    const key = name.replace(/^fs-/, "");
    state.convs = state.convs ?? {};
    state.convs[key] = { ...(state.convs[key] ?? {}), session: name, harnessSessionFile: file };
  }
  seedPromptTree(promptsDir, {
    message: "CONV {{text}}",
    identity: "COMMON",
    scheduled:
      '<message kind="{{task_kind}}">\n<name>{{schedule_name}}</name>\n<at>{{schedule_at}}</at>\n<late>{{schedule_late_seconds}}s</late>\n\n{{brief}}\n</message>',
  });
  mkdirSync(join(promptsDir, "messages"), { recursive: true });
  writeFileSync(join(promptsDir, "messages", "restart.md"), "RESTART");
  writeFileSync(join(promptsDir, "messages", "stall-notice.md"), "STALL {{job}}");
  const config = {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    bots: { pi: { name: "pi", agent: "pi" }, omp: { name: "omp", agent: "omp" } },
    promptsDir,
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    cli: "agent-relay",
    readEnv: () => ({}),
    envFile: (name) => join(configDir, name),
    commandDir: () => join(configDir, "relay-fake.cmd"),
  };
  const db = deps.db ?? openStateDb(":memory:");
  seedState(db, state);
  // A warm conversation is warm because a past job carries its session id; the transcript path
  // derives from that id through the runtime's layout.
  for (const name of sessions) {
    const key = name.replace(/^fs-/, "");
    const conversationId = conversationIdForKey(db, key);
    if (conversationId == null) continue;
    db.query(
      `INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text,key,agent_session_id)
       VALUES (?, 'conversation', 'done', ?, ?, ?, '', '', ?, ?)`,
    ).run(conversationId, Date.now(), Date.now(), `seed-${key}`, `prior-${key}`, name);
  }
  const replies = [];
  const logs = [];
  const prompts = [];
  const adapter = {
    ...adapterSurface(),
    name: "fake",
    chunkLimit: 2000,
    timeoutMs: 60_000,
    maxWorkers: 2,
    queueDepth: 1,
    worker: "stub",
    piBin: "/bin/true",
    sessionFor: (key) => key,
    reply: async (ctx, text) => (
      replies.push({ key: ctx.key, replyTo: ctx.replyTo, text }),
      { messageId: `m-${replies.length}` }
    ),
    postNotice: async (text) => (replies.push({ key: "notice", text }), { messageId: "notice-1" }),
    selfContext: (key) => ({ channel: "c1", thread: null, replyTo: null, boundKey: key }),
  };
  const spawnFn = spawn ?? (() => fakeChild({ stdout: "ok" }));
  const workerDeps = rpc
    ? { spawn: spawnFn }
    : {
        workerFactory: (options = {}) => {
          const worker = workerFromChild(spawnFn(), options);
          const send = worker.prompt;
          worker.prompt = (text) => {
            prompts.push(typeof text === "string" ? text : String(text?.text ?? ""));
            return send(text);
          };
          return worker;
        },
      };
  const core = wrapCoreWithState(
    createCore({
      adapter,
      config,
      deps: {
        workerFactoryForKind: createWorkerFactory,
        ...workerDeps,
        ...deps,
        db,
        log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
        now: clock ? () => clock.value : undefined,
      },
    }),
    db,
  );
  core.state.convs["th-1"] = {
    ...core.state.convs["th-1"],
    session: "th-1",
    rootText: "start point",
    lastMsgTs: null,
    activeJob: null,
  };
  function command(payload) {
    const dirPath = config.commandDir();
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(
      join(dirPath, `${Date.now()}-1.json`),
      JSON.stringify({ at: new Date().toISOString(), ...payload }),
    );
  }
  return { core, config, replies, logs, prompts, command, adapter, db };
}

const brief = (over = {}) => ({
  op: "schedule",
  key: "th-1",
  name: "d1",
  prompt: "check progress",
  dueAt: null,
  graceMs: 6 * 3_600_000,
  ...over,
});

test("TC-SJ1 a scheduled job keeps its state and an old job without dueAt never looks scheduled", async () => {
  const db = openStateDb(":memory:");
  const repos = createRepositories(db);
  const oldAt = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const plain = createJob("job-1", { key: "th-1", session: "th-1", dedupeId: "old", text: "hi" });
  Object.assign(plain, { status: "done", createdAt: oldAt, updatedAt: oldAt });
  repos.jobs.save(plain);
  const pending = createJob("job-2", {
    key: "th-1",
    session: "th-1",
    dedupeId: "sched",
    text: "later",
  });
  Object.assign(pending, {
    status: "scheduled",
    dueAt: new Date(Date.now() + 3_600_000).toISOString(),
    createdAt: oldAt,
    updatedAt: oldAt,
  });
  repos.jobs.save(pending);

  const dropped = pruneStateDb(db, Date.now());
  assert.equal(dropped, 1);
  assert.equal(repos.jobs.get("job-2")?.status, "scheduled");
  assert.equal(repos.jobs.get("job-1"), null);
});

test("TC-SJ2 a due job starts once and records how late it was", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, prompts } = harness({ clock });
  const dueAt = new Date(clock.value + 60_000).toISOString();
  await core.scheduleJob({ ...brief(), dueAt });
  clock.value += 61_000;
  assert.equal(await core.startDueJobs(), 1);
  await tick();
  assert.equal(prompts.length, 1);
  assert.equal(await core.startDueJobs(), 0);
  await tick();
  assert.equal(prompts.length, 1);
  // The harness seeds one finished job per warm session: only this round is under test.
  const jobs = Object.values(core.state.jobs).filter(
    (item) => !String(item.key).startsWith("prior-"),
  );
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].lateMs, 1000);
});

test("TC-SJ3 a future job stays scheduled until its dueAt passes", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, prompts } = harness({ clock });
  const job = await core.scheduleJob({
    ...brief(),
    dueAt: new Date(clock.value + 120_000).toISOString(),
  });
  assert.ok(job.job);
  assert.equal(core.state.jobs[job.job].status, "scheduled");
  assert.equal(await core.startDueJobs(), 0);
  await tick();
  assert.equal(prompts.length, 0);
  clock.value += 121_000;
  assert.equal(await core.startDueJobs(), 1);
  await tick();
  assert.equal(prompts.length, 1);
});

test("TC-SJ4 while the same key is busy the due job keeps waiting instead of queueing", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const hold = new EventEmitter();
  hold.pid = 999998;
  hold.stdout = new EventEmitter();
  hold.stderr = new EventEmitter();
  hold.kill = () => {};
  const { core } = harness({ clock, spawn: () => hold });
  await core.handle({
    key: "th-1",
    session: "th-1",
    dedupeId: "msg-1",
    authorId: "u-ok",
    text: "the user's work",
    channel: "c1",
  });
  const job = await core.scheduleJob({
    ...brief({ name: "d-wait" }),
    dueAt: new Date(clock.value + 1000).toISOString(),
  });
  clock.value += 2000;
  await core.startDueJobs();
  assert.equal(core.state.jobs[job.job].status, "scheduled");
  assert.equal(core.state.inbox.length, 0);
  assert.ok(core.state.jobs[job.job].waitLoggedAt);
  await tick();
  assert.equal(core.state.jobs[job.job].status, "scheduled");
});

test("TC-SJ5 five due jobs are all accepted and started without any interval or quota", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, prompts } = harness({ clock });
  for (let i = 0; i < 5; i += 1) {
    const outcome = await core.scheduleJob({
      ...brief({ name: `five-${i}` }),
      dueAt: new Date(clock.value - 1000).toISOString(),
    });
    assert.ok(outcome.job, JSON.stringify(outcome));
  }
  for (let i = 0; i < 6; i += 1) {
    await core.startDueJobs();
    await tick();
  }
  assert.equal(prompts.length, 5);
});

test("TC-SJ6 the thirteenth schedule inside an hour is refused as runaway", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core } = harness({ clock });
  const dueAt = new Date(clock.value + 3_600_000).toISOString();
  let refused = null;
  for (let i = 0; i < 13; i += 1) {
    const outcome = await core.scheduleJob({ ...brief({ name: `storm-${i}` }), dueAt });
    if (outcome.rejected) refused = outcome.rejected;
  }
  assert.equal(refused, "runaway");
  assert.equal(
    Object.values(core.state.jobs).filter((job) => job.status === "scheduled").length,
    12,
  );
});

test("TC-SJ7 a job past its grace expires without starting", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, prompts } = harness({ clock });
  const job = await core.scheduleJob({
    ...brief({ name: "late" }),
    dueAt: new Date(clock.value + 60_000).toISOString(),
    graceMs: 6 * 3_600_000,
  });
  clock.value += 7 * 3_600_000;
  assert.equal(await core.startDueJobs(), 1);
  assert.equal(core.state.jobs[job.job].status, "cancelled");
  assert.equal(core.state.jobs[job.job].error, "expired");
  await tick();
  assert.equal(prompts.length, 0);
});

test("TC-SJ8 a scheduled turn with no output ends as E3001 instead of a silent receipt", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, replies } = harness({ clock, spawn: () => fakeChild({ stdout: "", code: 0 }) });
  const job = await core.scheduleJob({ ...brief({ name: "quiet" }), dueAt: null });
  await tick();
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /^E3001:.* No answer produced$/m);
  assert.equal(core.state.jobs[job.job].status, "failed");
  assert.equal(core.state.jobs[job.job].code, "E3001");
});

test("TC-SJ15 a scheduled turn that answers the quiet word posts it and finishes", async () => {
  for (const raw of ["NOOP", "`NOOP`"]) {
    const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
    const { core, replies } = harness({ clock, spawn: () => fakeChild({ stdout: raw, code: 0 }) });
    const job = await core.scheduleJob({ ...brief({ name: "quiet-word" }), dueAt: null });
    await tick();
    assert.equal(
      replies.length,
      1,
      `scheduled replies are never filtered on the quiet word: ${JSON.stringify(replies)}`,
    );
    assert.match(replies[0].text, /noop/i);
    assert.equal(core.state.jobs[job.job].status, "done");
  }
});

test("TC-SJ9 a scheduled turn that exits non-zero posts E2002", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, replies } = harness({ clock, spawn: () => fakeChild({ stdout: "", code: 1 }) });
  const job = await core.scheduleJob({ ...brief({ name: "boom" }), dueAt: null });
  await tick();
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /^E2002:.* Dropped out midway$/m);
  assert.equal(core.state.jobs[job.job].status, "failed");
  assert.equal(core.state.jobs[job.job].code, "E2002");
});

test("TC-SJ10 a scheduled turn sends the origin tags and the brief, no template", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, prompts } = harness({ clock, sessions: ["th-1"] });
  core.scheduleJob({
    ...brief({ name: "render", prompt: "read the line count of /tmp/x" }),
    dueAt: null,
  });
  await tick();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^<message kind="scheduled">\n<name>render<\/name>\n<at>/);
  assert.match(prompts[0], /read the line count of \/tmp\/x/);
  assert.doesNotMatch(prompts[0], /\{\{/);
  assert.doesNotMatch(prompts[0], /COMMON|CONV/);
});

test("TC-SJ11 scheduled prompts stay message-only; full no longer splices developer rules", () => {
  const promptsLib = new PromptLibraryService({
    store: createPromptStore({
      dir: join(process.cwd(), "src/infra/prompts"),
      userDir: "/nonexistent",
    }),
    dir: join(process.cwd(), "src/infra/prompts"),
    userDir: "/nonexistent",
    configDir: undefined,
  });
  const text = promptsLib.scheduled({
    platform: "slack",
    adapter: {
      name: "slack",
      surface: "this session",
      chunkLimit: 8000,
      identityFor: () => null,
      workspaceFor: () => "",
    },
    inbound: { key: "th-1", channel: "c1", text: "a round pushed from outside" },
    task_kind: "scheduled",
    brief: "a round pushed from outside",
    full: true,
  });
  assert.match(text, /^<message kind="scheduled">/);
  assert.match(text, /a round pushed from outside/);
  assert.doesNotMatch(text, /<developer|Hard rules:/);
  assert.doesNotMatch(text, /\{\{/);
});

test("TC-SJ12 cancel moves a scheduled job to cancelled and a started one is left alone", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core } = harness({ clock });
  const job = await core.scheduleJob({
    ...brief({ name: "cancel-me" }),
    dueAt: new Date(clock.value + 60_000).toISOString(),
  });
  assert.deepEqual(core.cancelScheduled({ name: "cancel-me" }), { job: job.job });
  assert.equal(core.state.jobs[job.job].status, "cancelled");
  assert.equal(core.cancelScheduled({ name: "cancel-me" }).rejected, "already-started");
});

test("TC-SJ14 slack keeps the conversation key and says which keys are already message ids", () => {
  const slack = createSlack({
    config: {
      configDir: tmpdir(),
      configFile: "/tmp/config.json",
      configProblem: null,
      bots: { pi: { name: "pi", appToken: "xapp", botToken: "xoxb", botUser: "UPI", agent: "pi" } },
      groups: [{ name: "system", channel: "C1" }],
    },
  });
  assert.deepEqual(slack.selfContext("1793850902.242119"), {
    channel: "C1",
    thread: "1793850902.242119",
    replyTo: "1793850902.242119",
    boundKey: "1793850902.242119",
    botId: "pi",
  });
  assert.deepEqual(slack.selfContext("slack-1793850902242119-grok"), {
    channel: "C1",
    thread: "1793850902.242119",
    replyTo: "1793850902.242119",
    boundKey: "slack-1793850902242119-grok",
    botId: "grok",
  });
  assert.deepEqual(slack.selfContext("sentry-fixer-slack-r82").boundKey, "sentry-fixer-slack-r82");
  assert.equal(slack.selfContext("slack-1793850902242119-grok").botId, "grok");
  assert.equal(slack.resolveThread("1793850902.242119"), "1793850902.242119");
  assert.equal(
    slack.resolveThread("slack-1793850902242119-pi"),
    "1793850902.242119",
    "a session key answers with its own thread",
  );
  assert.equal(slack.resolveThread("sentry-fixer-slack-r82"), null);
  assert.equal(slack.resolveThread("notice-ntc-166"), null);
});

test("TC-SJ16 a scheduled turn threads under the conversation's recorded message, a notice's own message, or the channel top", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, replies } = harness({ clock });
  core.state.convs["loop-fake-1-r7"] = {
    session: "fs-1",
    rootText: "round",
    lastMsgTs: null,
    messageId: "1794981707.262569",
    activeJob: null,
  };
  core.state.convs["notice-ntc-1"] = {
    session: "fs-2",
    rootText: "notice",
    lastMsgTs: null,
    messageId: null,
    activeJob: null,
  };
  core.state.notices["ntc-1"] = {
    id: "ntc-1",
    messageId: "1794474032.795939",
    text: "notice body",
  };
  core.state.convs["loop-fake-1-r8"] = {
    session: "fs-3",
    rootText: "empty round",
    lastMsgTs: null,
    messageId: null,
    activeJob: null,
  };

  for (const [key, name] of [
    ["loop-fake-1-r7", "round"],
    ["notice-ntc-1", "notice"],
    ["loop-fake-1-r8", "bare"],
  ]) {
    const made = await core.scheduleJob({
      op: "schedule",
      key,
      name,
      prompt: "check progress",
      dueAt: null,
      graceMs: 6 * 3_600_000,
    });
    assert.ok(made.job, `${name} scheduled`);
    await tick();
  }

  const targets = replies.map((item) => item.replyTo);
  assert.equal(targets[0], "1794981707.262569", "a round's own message is the thread root");
  assert.equal(targets[1], "1794474032.795939", "a notice conversation threads under that notice");
  assert.equal(replies.length, 3, "the third round fails instead of guessing a thread");
  assert.match(replies[2].text, /^E4002:/, "the failure names the missing thread");
  assert.deepEqual(
    Object.values(core.state.jobs)
      .filter((job) => !String(job.key).startsWith("prior-"))
      .map((job) => job.status)
      .sort(),
    ["done", "done", "failed"],
    "the two that had a thread finish; the third fails",
  );
});

test("TC-SJ17 a key that is already a message id needs no recorded message", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, replies, adapter } = harness({ clock, sessions: ["th-1", "1794206521.110229"] });
  adapter.resolveThread = (key) => (/^\d{10}\.\d+$/.test(String(key)) ? String(key) : null);
  core.state.convs["1794206521.110229"] = {
    ...core.state.convs["1794206521.110229"],
    session: "1794206521.110229",
    rootText: "human thread",
    lastMsgTs: null,
    messageId: null,
    activeJob: null,
  };
  await core.scheduleJob({
    op: "schedule",
    key: "1794206521.110229",
    name: "human",
    prompt: "check progress",
    dueAt: null,
    graceMs: 6 * 3_600_000,
  });
  await tick();
  assert.equal(
    replies[0].replyTo,
    "1794206521.110229",
    "a user thread's key is a message id, so it is used as-is",
  );
});

test("TC-SC1 --join turns a scheduled turn into a wake turn", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core } = harness({ clock, spawn: () => fakeChild({ stdout: "" }) });
  const job = await core.scheduleJob({ ...brief({ name: "late" }), dueAt: null, join: true });
  await tick();
  assert.equal(core.state.jobs[job.job].kind, "wake");
});

test("TC-SC2 without --join the turn stays scheduled and waits its turn", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core } = harness({ clock, spawn: () => fakeChild({ stdout: "" }) });
  const job = await core.scheduleJob({ ...brief({ name: "plain" }), dueAt: null });
  await tick();
  assert.equal(core.state.jobs[job.job].kind, "scheduled");
});

function rpcChild({ answer = "answer" } = {}) {
  const child = new EventEmitter();
  child.pid = 770001;
  child.written = [];
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.prompted = 0;
  let streaming = false;
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const record = JSON.parse(String(chunk).trim());
      child.written.push(record);
      const ok = (data) =>
        setImmediate(() =>
          child.stdout.emit(
            "data",
            `${JSON.stringify({ id: record.id, type: "response", command: record.type, success: true, data })}\n`,
          ),
        );
      if (record.type === "get_state")
        return ok({
          sessionId: "th-1",
          messageCount: 2,
          isStreaming: streaming,
          pendingMessageCount: 0,
        });
      if (record.type === "prompt") {
        child.prompted += 1;
        streaming = true;
        ok({ disposition: "started" });
        if (!child.hold) setImmediate(() => child.settle());
        return;
      }
      if (record.type === "steer") return ok({ disposition: "queued" });
      if (record.type === "clear_queue") return ok({ steering: [], followUp: [] });
      return ok({});
    },
    end: () => {},
    on: () => {},
  };
  child.settle = () => {
    child.stdout.emit(
      "data",
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" } })}\n`,
    );
    streaming = false;
    child.stdout.emit("data", `${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
  };
  child.kill = () => {};
  return child;
}

test("TC-SC3 a --join schedule lands as a steer on the running turn instead of a new job", async () => {
  const child = rpcChild();
  child.hold = true;
  const { core, adapter, replies } = harness({ spawn: () => child, rpc: true });
  adapter.worker = "pi";
  adapter.workerMode = "rpc";
  await core.handle({
    key: "th-1",
    session: "th-1",
    dedupeId: "m1",
    messageId: "m1",
    text: "first question",
    channel: "c1",
    authorId: "u-ok",
  });
  await tick();
  assert.equal(child.prompted, 1, "the first message started the turn");
  const before = Object.keys(core.state.jobs).length;
  const made = await core.scheduleJob({ ...brief({ name: "late-wake" }), dueAt: null, join: true });
  assert.ok(made.outcome === "steered", `steered, got ${JSON.stringify(made)}`);
  assert.equal(Object.keys(core.state.jobs).length, before, "no extra job is created");
  const active = core.state.jobs[core.state.convs["th-1"].activeJob];
  assert.equal((active.steers ?? []).length, 1, "the result is queued on the running turn");
  assert.equal((active.steers ?? [])[0].kind, "wake");
  const steer = child.written.find((record) => record.type === "steer");
  assert.ok(steer, "the wake landed as a steer");
  assert.match(steer.message, /^<message kind="wake">/);
  assert.match(steer.message, /<name>late-wake<\/name>/);
  assert.match(steer.message, /check progress/);
  assert.match(steer.message, /<developer kind="steer">/);
  assert.doesNotMatch(
    steer.message,
    /<sender>/,
    "a wake is the relay's own brief, not a person's message",
  );
  child.settle();
  await tick();
  assert.equal(replies.length, 1, "the joined wake adds no delivery of its own");
  assert.equal(replies[0].text, "answer");
});

test("TC-SC4 a --join schedule on an idle conversation still starts its own round", async () => {
  const child = rpcChild();
  const { core, adapter } = harness({ spawn: () => child, rpc: true });
  adapter.worker = "pi";
  adapter.workerMode = "rpc";
  const made = await core.scheduleJob({ ...brief({ name: "idle-wake" }), dueAt: null, join: true });
  assert.ok(made.job, `started a round, got ${JSON.stringify(made)}`);
  assert.equal(core.state.jobs[made.job].kind, "wake");
});

test("TC-SC5 a due wake job merges into a running turn instead of queueing behind it", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const child = rpcChild();
  child.hold = true;
  const { core, adapter, replies } = harness({ spawn: () => child, clock, rpc: true });
  adapter.worker = "pi";
  adapter.workerMode = "rpc";
  const made = await core.scheduleJob({
    ...brief({ name: "due-wake" }),
    dueAt: new Date(clock.value + 1000).toISOString(),
    join: true,
  });
  await core.handle({
    key: "th-1",
    session: "th-1",
    dedupeId: "m1",
    messageId: "m1",
    text: "first question",
    channel: "c1",
    authorId: "u-ok",
  });
  await tick();
  clock.value += 3000;
  await core.startDueJobs();
  await tick();
  const wakeJob = core.state.jobs[made.job];
  assert.equal(wakeJob.status, "done", "the due job closed as merged");
  assert.ok(wakeJob.mergedInto, "it recorded where it went");
  assert.equal(
    core.state.jobs[wakeJob.mergedInto].steers.length,
    1,
    "the running turn picked it up",
  );
  const steer = child.written.find((record) => record.type === "steer");
  assert.ok(steer, "the wake landed as a steer");
  assert.match(steer.message, /^<message kind="wake">/);
  assert.match(steer.message, /<name>due-wake<\/name>/);
  assert.match(steer.message, /<late>2s<\/late>/);
  assert.match(steer.message, /check progress/);
  assert.match(steer.message, /<developer kind="steer">/);
  assert.doesNotMatch(steer.message, /<sender>/);
  child.settle();
  await tick();
  assert.equal(replies.length, 1, "the merged wake rides the host job's single terminal");
  assert.equal(replies[0].text, "answer");
});

test("TC-SJ20 a conversation whose session is gone fails with E4003 instead of a fresh common block", async () => {
  const clock = { value: Date.parse("2026-11-05T20:00:00+08:00") };
  const { core, prompts, replies } = harness({ clock, sessions: [] });
  core.state.convs["th-1"] = {
    session: "th-1",
    rootText: "start point",
    lastMsgTs: null,
    messageId: "1796000000.000001",
    activeJob: null,
  };
  const made = await core.scheduleJob({ ...brief({ name: "gone" }), dueAt: null });
  assert.ok(made.job, "the job is accepted");
  await tick();
  assert.equal(prompts.length, 0, "no worker is started without a conversation to continue");
  const job = core.state.jobs[made.job];
  assert.equal(job.status, "failed");
  assert.equal(job.code, "E4003");
  assert.ok(
    replies.some((item) => item.text.startsWith("E4003:")),
    "the failure is announced",
  );
});

test("TC-DB29 a scheduled turn writes its row with the name and the due time", async () => {
  const db = openStateDb(":memory:");
  const key = "slack-1796633842660939-pi";
  const tid = ensureThread(db, {
    threadTs: "1796633842.660939",
    channel: "C0",
    rootText: "hi",
    at: Date.now(),
  });
  ensureConversation(db, { threadId: tid, botId: "pi", at: Date.now() });
  const { core } = harness({ deps: { db } });
  const sent = await core.scheduleJob({
    op: "schedule",
    key,
    name: "db-check-1",
    prompt: "take a look at the time",
    dueAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  assert.equal(sent.rejected, undefined);
  const row = db.query("SELECT * FROM jobs WHERE name = 'db-check-1'").get();
  assert.ok(row, "The schedule must have a row before it starts running");
  assert.equal(row.status, "scheduled");
  assert.equal(row.text, "take a look at the time");
});

test("TC-DB30 a --loop-round schedule lands on the round, not on a conversation", async () => {
  const db = openStateDb(":memory:");
  const { core } = harness({ deps: { db } });
  // The parent row and round are provided by a loop round that has run
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run(
    "intake-slack",
    "0 9 * * *",
    "armed",
    Date.now(),
  );
  db.query(
    "INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text) VALUES ('loop','done',?,?,?,?,?)",
  ).run(Date.now(), Date.now(), "r2", "r", "r");
  const loopJobId = db.query("SELECT id FROM jobs").get().id;
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    loopJobId,
    "intake-slack",
    2,
    Date.now(),
  );
  const round = db.query("SELECT id FROM loop_rounds").get().id;

  const sent = await core.scheduleJob({
    key: "",
    name: "round-check-1",
    prompt: "recheck in seven days",
    dueAt: new Date(Date.now() + 86_400_000).toISOString(),
    targetRoundId: round,
  });
  assert.equal(
    sent.rejected,
    undefined,
    "With an integer round, it shouldn't be rejected because the conversation key doesn't exist",
  );
  assert.equal(
    sent.rejected,
    undefined,
    "With an integer round, it shouldn't be rejected because the conversation key doesn't exist",
  );
  const row = db.query("SELECT * FROM jobs WHERE name = 'round-check-1'").get();
  assert.equal(row.conversation_id, null);
  assert.equal(row.target_loop_round_id, round);
});

test("TC-DB31 a round id with no matching round is refused, not thrown", async () => {
  const { core } = harness();
  const sent = await core.scheduleJob({
    key: "",
    name: "no-db-round",
    prompt: "take a look",
    dueAt: null,
    targetRoundId: 7,
  });
  assert.equal(sent.rejected, "unknown-round", "A missing round is a refusal, never a throw");
});
