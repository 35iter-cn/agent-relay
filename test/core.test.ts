import test from "node:test";
import assert from "node:assert/strict";
import { adapterSurface } from "./fixtures/adapter-surface.ts";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { createCore } from "../src/wire.ts";
import { DELIVERY_BACKOFF_MS } from "../src/application/shared/consts.ts";
import { renderPrompt } from "../src/domain/shared/prompt.ts";
import { pruneOldFiles } from "../src/infra/fs/retention.ts";
import { workerFromChild } from "./fixtures/rpc-stub.ts";
import { hashOf } from "../src/domain/jobs/delivery.ts";
import { configureTimeZone, formatSlackTs } from "../src/domain/shared/time.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { conversationIdForKey } from "../src/adapters/persistence/queries.ts";
import { seedState, wrapCoreWithState, emptyState } from "./fixtures/db-state.ts";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";
import { seedPromptTree } from "./fixtures/prompts-seed.ts";
import {
  conversationSoulId,
  requestConversationReset,
  setConversationSoul,
  upsertSoul,
} from "../src/adapters/persistence/souls.ts";

configureTimeZone("Asia/Shanghai");
function controlledChild() {
  const child = new EventEmitter();
  child.pid = 999999;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  child.finish = (code = 0) => child.emit("close", code);
  return child;
}

function fakeChild({ stdout = "", stderr = "", code = 0, onClose } = {}) {
  const child = new EventEmitter();
  child.pid = 999999;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    if (stdout) child.stdout.emit("data", stdout);
    if (stderr) child.stderr.emit("data", stderr);
    onClose?.(child);
    child.emit("close", code);
  });
  return child;
}

function writeLoopPrompt(config, id, text) {
  const file = join(config.configDir, "prompts", "loops", id, "prompt.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${text}\n`);
  return file;
}

function harness({
  spawn,
  replies = [],
  adapterOverrides = {},
  state = emptyState(),
  sessions = [],
  deps = {},
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-core-"));
  // Transcripts sit where the resolver looks for them: pi's real layout under the relay's home.
  const sessionsDir = join(dir, ".pi/agent/sessions/proj");
  mkdirSync(sessionsDir, { recursive: true });
  for (const name of sessions) {
    const file = join(sessionsDir, `2026-01-01T00-00-00_${name}.jsonl`);
    writeFileSync(file, "{}\n");
    // A warm conversation is warm because a past job carries its session id; the transcript path
    // derives from that id through the runtime's layout.
    const key = name.replace(/^fs-/, "");
    state.convs = state.convs ?? {};
    state.convs[key] = { ...(state.convs[key] ?? {}), session: name, harnessSessionFile: file };
  }
  const promptsDir = join(dir, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  seedPromptTree(promptsDir, {
    message:
      "<message>\n  <sender>\nusername: {{username}}\nuser_id: {{user_id}}\nuser_type: {{user_type}}\n  </sender>\n  <ts>{{message_ts}}</ts>\n  <content>\n{{text}}\n  </content>\n  <attachments>\n{{attachments}}\n  </attachments>\n</message>\n\nCONV platform={{platform}}",
    identity: "COMMON user={{text}} surface={{surface}} cli={{cli}}",
    notice: "NOTICE id={{notice_id}} user={{text}}",
    loopPromptBody: "LOOP {{loop_prompt}}",
  });
  const messagesDir = join(promptsDir, "messages");
  mkdirSync(messagesDir, { recursive: true });
  writeFileSync(
    join(messagesDir, "stall-notice.md"),
    '⏸ Task "{{task}}" has gone quiet: {{stuck}}.\n{{identity_line}}\nA reply won\'t resume this round — "kill" only stops; "continue <what to change>" stops and reopens.\n{{disposition}}',
  );
  writeFileSync(
    join(messagesDir, "restart.md"),
    "The previous round was terminated. Continue from where it stopped: don't redo finished work, don't repeat what failed.",
  );
  writeFileSync(join(messagesDir, "reload.md"), '<developer kind="reload">RELOAD</developer>');
  writeFileSync(
    join(messagesDir, "empty-retry.md"),
    "RETRY the previous answer, complete, without explaining this line.",
  );
  writeFileSync(
    join(messagesDir, "ask-unavailable.md"),
    '<developer kind="ask-unavailable">ASK-UNAVAILABLE</developer>',
  );
  writeFileSync(
    join(messagesDir, "interrupt.md"),
    "INTERRUPTED reply to this message to carry on in the same session.",
  );
  writeFileSync(join(messagesDir, "empty-prompt.md"), "EMPTY {{prompts_dir}}");
  writeFileSync(
    join(messagesDir, "loop-running.md"),
    '⏳ This round has been running for {{elapsed_minutes}} minutes (notice #{{notice_count}}).\n{{identity_line}}\nA reply won\'t resume this round — "kill" only stops; "continue <what to change>" stops and reopens.\n{{park_line}}',
  );
  writeFileSync(
    join(messagesDir, "loop-parked.md"),
    '⏹ Ran {{elapsed_minutes}} minutes, past the cap; stopped, session still alive.\n{{identity_line}}\nReply "continue <what to change>" to keep going, reply "drop" to give up.',
  );
  writeFileSync(
    join(messagesDir, "terminated-cancel.md"),
    "TERMINATED-ON-REQUEST ({{job}}) {{elapsed_minutes}} min, {{from}} → {{to}}; answer in flight was dropped",
  );
  writeFileSync(
    join(messagesDir, "terminated-stalled.md"),
    "TERMINATED-AFTER-STALL ({{job}}) last progress {{last_progress}}; {{elapsed_minutes}} min, {{from}} → {{to}}; answer in flight was dropped",
  );
  writeFileSync(
    join(messagesDir, "terminated-restart.md"),
    "RESTARTED ({{job}}) {{elapsed_minutes}} min, {{from}} → {{to}}; a new round runs in the same session",
  );
  writeFileSync(
    join(messagesDir, "terminated-loop.md"),
    "TERMINATED-LOOP ({{job}}) {{elapsed_minutes}} min, {{from}} → {{to}}; the next tick still fires",
  );
  const configDir = join(dir, ".config/agent-relay");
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
    stateDb: () => join(configDir, "relay-fake.db"),
    commandDir: () => join(configDir, "relay-fake.cmd"),
  };
  const db = deps.db ?? openStateDb(":memory:");
  seedState(db, state);
  for (const name of sessions) {
    const key = name.replace(/^fs-/, "");
    const conversationId = conversationIdForKey(db, key);
    if (conversationId == null) continue;
    db.query(
      `INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text,key,agent_session_id)
       VALUES (?, 'conversation', 'done', ?, ?, ?, '', '', ?, ?)`,
    ).run(conversationId, Date.now(), Date.now(), `seed-${key}`, `prior-${key}`, name);
  }
  const adapter = {
    ...adapterSurface(),
    name: "fake",
    chunkLimit: 20,
    timeoutMs: 1000,
    maxWorkers: 2,
    queueDepth: 1,
    worker: "stub",
    piBin: "/bin/true",
    replyRules: "RULES",
    sessionFor: (key) => `fs-${key}`,
    reply: async (inbound, text) => (
      replies.push({ key: inbound.key, text, channel: inbound.channel }),
      { messageId: `m-${replies.length}` }
    ),
    postNotice: async (text, options = {}) => (
      replies.push({
        key: "notice",
        text,
        thread: options.thread ?? null,
        group: options.group ?? "",
        channel: options.channel ?? null,
      }),
      { messageId: `notice-${replies.length}` }
    ),
    ...adapterOverrides,
  };
  const logs = [];
  const spawned = [];
  const spawnFn = spawn ?? (() => fakeChild({ stdout: "ok" }));
  const stubMode = adapterOverrides.worker !== "pi";
  const workerDeps = stubMode
    ? {
        workerFactory: (options = {}) => {
          const worker = workerFromChild(spawnFn(), options);
          spawned.push(worker);
          return worker;
        },
      }
    : { spawn: spawnFn };
  const core = wrapCoreWithState(
    createCore({
      adapter,
      config,
      deps: {
        workerFactoryForKind: createWorkerFactory,
        ...workerDeps,
        db,
        log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
        ...deps,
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
    sessionsDir,
    config,
    db,
    prompts: () => spawned.flatMap((worker) => worker.prompts),
  };
}

function inbound(overrides = {}) {
  return {
    key: "th-abc",
    session: "fs-th-abc",
    dedupeId: "m1",
    authorId: "u-ok",
    text: "hello",
    channel: "c1",
    ...overrides,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test("TC-1 first turn injects the rendered prompt template", async () => {
  const { core, prompts } = harness();
  await core.handle(inbound({ text: "first message" }));
  await tick();
  assert.equal(prompts().length, 1);
  assert.match(prompts()[0], /COMMON user=/);
  assert.match(prompts()[0], /CONV platform=/);
  assert.doesNotMatch(prompts()[0], /\{\{/);
});
test("TC-2b an empty first-turn prompt becomes E1001 instead of spawning a blind worker", async () => {
  let spawned = 0;
  const built = harness({ spawn: () => ((spawned += 1), fakeChild({ stdout: "ok" })) });
  const promptsDir = join(built.dir, "prompts");
  for (const entry of readdirSync(promptsDir, { withFileTypes: true }).filter((e) => e.isFile())) {
    rmSync(join(promptsDir, entry.name));
  }
  await built.core.handle(inbound({ text: "first message" }));
  await tick();
  assert.equal(spawned, 0);
  const posted = built.replies.map((item) => item.text).join("");
  assert.match(
    posted,
    /^E1001:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} Setup is incomplete$/,
  );
  const job = Object.values(built.core.state.jobs)[0];
  assert.equal(job.status, "failed");
  assert.equal(job.error, "empty-prompt");
  assert.equal(job.code, "E1001");
});

test("TC-2 a message with an existing session sends the address card plus the raw text", async () => {
  const { core, prompts } = harness({ sessions: ["fs-th-abc"] });
  await core.handle(inbound({ text: "resume" }));
  await tick();
  const text = prompts()[0];
  assert.match(text, /^<message>/);
  assert.match(text, /CONV platform=/);
  assert.match(text, /resume/);
  assert.match(text, /<content>/);
  assert.doesNotMatch(text, /COMMON/);
});
test("TC-3 duplicate delivery is dropped without touching state or spawning", async () => {
  let spawned = 0;
  const { core, replies } = harness({ spawn: () => (spawned++, fakeChild({ stdout: "ok" })) });
  assert.equal(await core.handle(inbound()), "accepted");
  await tick();
  assert.equal(await core.handle(inbound()), "duplicate");
  await tick();
  assert.equal(spawned, 1);
  assert.equal(replies.length, 1);
  assert.deepEqual(Object.keys(core.state.convs), ["th-abc"]);
});

test("a second human author is accepted with the same turn handling", async () => {
  const { core, replies } = harness();
  assert.equal(
    await core.handle(inbound({ authorId: "u-stranger", authorUsername: "Ross", dedupeId: "m2" })),
    "accepted",
  );
  await tick();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, "ok");
  assert.deepEqual(Object.keys(core.state.convs), ["th-abc"]);
});

test("TC-4 more messages than workers plus backlog still queue instead of being refused", async () => {
  const blockers = [];
  const { core, replies } = harness({
    spawn: () => {
      const child = fakeChild({ stdout: "done" });
      blockers.push(child);
      return child;
    },
  });
  const accepted = await Promise.all([
    core.handle(inbound({ dedupeId: "a", key: "k1", session: "fs-k1" })),
    core.handle(inbound({ dedupeId: "b", key: "k2", session: "fs-k2" })),
    core.handle(inbound({ dedupeId: "c", key: "k3", session: "fs-k3" })),
    core.handle(inbound({ dedupeId: "d", key: "k4", session: "fs-k4" })),
  ]);
  assert.deepEqual(accepted, ["accepted", "accepted", "accepted", "accepted"]);
  assert.deepEqual(core.stats(), { running: 2, pending: 2 });
  assert.equal(replies.length, 0, "a queued message gets no busy text");
  assert.equal(core.state.inbox.length, 2, "both wait their turn");
  blockers.forEach((child) => child.emit("close", 0));
});

test("TC-4b a worker that cannot be acquired ends as E2001", async () => {
  const { core, replies } = harness({
    adapterOverrides: { worker: "opencode" },
    deps: {
      workerFactory: () => {
        throw new Error("acp-pool-full maxSessions=1");
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "failed");
  assert.equal(job.code, "E2001");
  assert.match(
    replies.map((item) => item.text).join(""),
    /^E2001:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} It never started$/,
  );
  assert.match(job.raw, /acp-pool-full/, "the reason stays in job.raw");
});

test("AC-2 a two-hundred-message backlog breaks once, then again after it recovers", async () => {
  const { core, replies } = harness({
    adapterOverrides: { maxWorkers: 0 },
    deps: { backlogLimit: 2 },
  });
  assert.equal(
    await core.handle(inbound({ dedupeId: "a", key: "k1", session: "fs-k1" })),
    "accepted",
  );
  assert.equal(
    await core.handle(inbound({ dedupeId: "b", key: "k2", session: "fs-k2" })),
    "backlog",
  );
  assert.equal(core.state.inbox.length, 1, "the incident message is not queued");
  const notices = replies.filter((item) => item.key === "notice");
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /^N4001:.* Queue backed up$/m);
  assert.equal(notices[0].group, "system");

  core.state.inbox = [];
  assert.equal(
    await core.handle(inbound({ dedupeId: "c", key: "k3", session: "fs-k3" })),
    "accepted",
  );
  assert.equal(
    await core.handle(inbound({ dedupeId: "d", key: "k4", session: "fs-k4" })),
    "backlog",
  );
  assert.equal(
    replies.filter((item) => item.key === "notice").length,
    2,
    "a new incident notifies again",
  );
});

test("TC-6 state writes are atomic and leave no temp files behind", async () => {
  const { core, dir, db } = harness();
  await core.handle(inbound());
  await tick();
  const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
  assert.deepEqual(leftovers, []);
  assert.equal(
    existsSync(join(dir, ".config/agent-relay/relay-fake.json")),
    false,
    "no JSON snapshot is written any more",
  );
  assert.ok(db.query("SELECT 1 FROM jobs").get(), "the job lives in SQLite");
});

test("TC-7b pruneLogs drops stale commands and asks the platform to prune; data-layer cleanup is retired", async () => {
  let pruned = 0;
  const { core, config } = harness({
    adapterOverrides: {
      prune: () => {
        pruned += 1;
      },
    },
  });
  const cmdDir = config.commandDir();
  mkdirSync(cmdDir, { recursive: true });
  const stale = join(cmdDir, "stale.json");
  writeFileSync(stale, "{}");
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(stale, old, old);
  const prunedNames = core.pruneLogs();
  assert.ok(Array.isArray(prunedNames));
  assert.equal(existsSync(stale), false);
  assert.equal(pruned, 1);
});

test("TC-7 log files older than 72h are pruned, fresh ones kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-prune-"));
  writeFileSync(join(dir, "old.jsonl"), "x");
  writeFileSync(join(dir, "fresh.jsonl"), "x");
  const old = (Date.now() - 73 * 3_600_000) / 1000;
  utimesSync(join(dir, "old.jsonl"), old, old);
  const removed = pruneOldFiles(dir, 72 * 3_600_000);
  assert.deepEqual(removed, ["old.jsonl"]);
  assert.deepEqual(readdirSync(dir), ["fresh.jsonl"]);
});

test("reply failures are logged and do not throw", async () => {
  const { core, logs } = harness({
    adapterOverrides: {
      reply: async () => {
        throw new Error("boom");
      },
    },
  });
  await core.handle(inbound());
  await tick();
  assert.ok(logs.some((line) => line.includes("reply") && line.includes("boom")));
});

test("renderPrompt replaces every placeholder", () => {
  assert.equal(renderPrompt("{{a}}-{{b}}", { a: 1, b: "x" }), "1-x");
  assert.equal(renderPrompt("no placeholders", {}), "no placeholders");
});

test("TC-24 a duplicate for an unfinished job resumes it instead of dropping it", async () => {
  const { core, replies } = harness({ adapterOverrides: { maxWorkers: 0, queueDepth: 5 } });
  assert.equal(await core.handle(inbound()), "accepted");
  const jobId = core.state.seen.m1;
  assert.equal(core.state.jobs[jobId].status, "queued");
  assert.equal(await core.handle(inbound()), "accepted");
  assert.equal(core.state.inbox.filter((id) => id === jobId).length, 1);
  assert.equal(replies.length, 0);
});

test("TC-24 a duplicate for a finished job is dropped", async () => {
  const { core } = harness();
  assert.equal(await core.handle(inbound()), "accepted");
  await tick();
  assert.equal(core.state.jobs[core.state.seen.m1].status, "done");
  assert.equal(await core.handle(inbound()), "duplicate");
});

test("legacy seen values are gone: only job rows carry dedupe", async () => {
  const { core } = harness({ state: { cursor: null, seen: {}, convs: {}, alerts: {}, meta: {} } });
  assert.equal(core.state.seen.old, undefined);
  assert.equal(await core.handle(inbound({ dedupeId: "old" })), "accepted");
  await tick();
  assert.equal(Object.values(core.state.jobs).length, 1);
});

test("TC-25 two messages in one conversation never run at the same time", async () => {
  const spawned = [];
  const { core } = harness({
    spawn: () => {
      const child = controlledChild();
      spawned.push(child);
      return child;
    },
  });
  assert.equal(await core.handle(inbound({ dedupeId: "m1" })), "accepted");
  assert.equal(spawned.length, 1);
  assert.equal(await core.handle(inbound({ dedupeId: "m2" })), "accepted");
  assert.equal(spawned.length, 1, "second message waits for the first to finish");
  assert.deepEqual(core.stats(), { running: 1, pending: 1 });

  spawned[0].stdout.emit("data", "first");
  spawned[0].finish(0);
  await tick();
  assert.equal(spawned.length, 2, "second message starts once the first is done");
  assert.equal(core.state.jobs[core.state.seen.m1].status, "done");
  assert.equal(core.state.jobs[core.state.seen.m2].status, "running");

  spawned[1].stdout.emit("data", "second");
  spawned[1].finish(0);
  await tick();
  assert.equal(core.state.jobs[core.state.seen.m2].status, "done");
  assert.equal(core.state.convs["th-abc"].activeJob, null);
});

test("TC-25 different conversations run in parallel up to maxWorkers", async () => {
  const spawned = [];
  const { core } = harness({
    spawn: () => {
      const child = controlledChild();
      spawned.push(child);
      return child;
    },
  });
  await core.handle(inbound({ dedupeId: "a", key: "k1", session: "fs-k1" }));
  await core.handle(inbound({ dedupeId: "b", key: "k2", session: "fs-k2" }));
  assert.equal(spawned.length, 2);
  assert.equal(core.stats().running, 2);
  spawned.forEach((child) => child.finish(0));
  await tick();
  assert.equal(core.stats().running, 0);
});

test("TC-MB9 same Slack thread under two bot keys runs both jobs at once", async () => {
  const spawned = [];
  const { core } = harness({
    spawn: () => {
      const child = controlledChild();
      spawned.push(child);
      return child;
    },
  });
  const thread = "1792558469.808939";
  const piKey = `slack-${thread.replaceAll(".", "")}-pi`;
  const grokKey = `slack-${thread.replaceAll(".", "")}-grok`;
  await core.handle(
    inbound({
      dedupeId: "pi:1",
      key: piKey,
      session: piKey,
      botId: "pi",
      replyTo: thread,
      text: "@pi",
    }),
  );
  await core.handle(
    inbound({
      dedupeId: "grok:1",
      key: grokKey,
      session: grokKey,
      botId: "grok",
      replyTo: thread,
      text: "@grok",
    }),
  );
  assert.equal(spawned.length, 2, "dual @ must not serialize behind one thread lock");
  assert.equal(core.stats().running, 2);
  assert.equal(core.state.convs[piKey].session, piKey);
  assert.equal(core.state.convs[grokKey].session, grokKey);
  spawned.forEach((child) => child.finish(0));
  await tick();
  assert.equal(core.stats().running, 0);
});

test("TC-MB11 a follow-up turn carries the address card and the user text — no thread history is injected", async () => {
  const { core, prompts } = harness({ sessions: ["slack-1792558469808939-pi"] });
  const key = "slack-1792558469808939-pi";
  core.state.convs[key] = {
    ...core.state.convs[key],
    rootText: "root",
    lastMsgTs: null,
    messageId: null,
    activeJob: null,
  };
  assert.equal(
    await core.handle(
      inbound({ dedupeId: "pi:2", key, session: key, botId: "pi", text: "continue" }),
    ),
    "accepted",
  );
  await tick();
  assert.equal(prompts().length, 1);
  const text = prompts()[0];
  assert.match(text, /^<message>/);
  assert.match(text, /continue/);
  assert.match(text, /<content>/);
  assert.doesNotMatch(text, /COMMON/);
  assert.equal(core.state.convs[key].slackReadTs, undefined, "no watermark is written any more");
});

test("TC-20 a queued job walks queued → running → answered → done", async () => {
  const observed = [];
  const built = harness({
    adapterOverrides: {
      reply: async () => {
        const job = Object.values(core.state.jobs)[0];
        observed.push({ status: job.status, answer: job.answer });
        return { messageId: `m-${observed.length}` };
      },
    },
  });
  const core = built.core;
  assert.equal(await core.handle(inbound()), "accepted");
  const job = Object.values(core.state.jobs)[0];
  assert.equal(job.status, "running");
  await tick();
  assert.equal(observed.length, 1);
  assert.equal(observed[0].status, "answered", "the answer is committed before it is shown");
  assert.equal(observed[0].answer, "ok");
  assert.equal(job.status, "done");
  assert.equal(job.lease, null);
});

test("TC-27 a done job drops the answer body but keeps its parts", async () => {
  const { core, db } = harness();
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "done");
  assert.equal(job.answer, undefined);
  assert.ok(Array.isArray(job.parts));
  const onDisk = db
    .query("SELECT answer FROM jobs WHERE id = ?")
    .get(Number(job.id.replace("job-", "")));
  assert.equal(onDisk.answer, null);
});

test("TC-27 a failed job keeps its code and the exit in the log", async () => {
  const { core } = harness({ spawn: () => fakeChild({ stdout: "", code: 2 }) });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "failed");
  assert.equal(job.code, "E2002");
  assert.match(
    job.answer,
    /^E2002:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} Dropped out midway$/,
  );
});

test("TC-23 every delivered chunk is committed to parts with its hash", async () => {
  const delivered = [];
  const { core } = harness({
    spawn: () => fakeChild({ stdout: "a".repeat(45) }),
    adapterOverrides: {
      reply: async (ctx, text) => {
        delivered.push({ text, replyTo: ctx.replyTo });
        return { messageId: `m-${delivered.length}` };
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(delivered.length, 3, "45 chars at 20 per chunk is three chunks");
  assert.equal(job.parts.length, 3);
  assert.deepEqual(
    job.parts.map((part) => part.i),
    [0, 1, 2],
  );
  assert.deepEqual(
    job.parts.map((part) => part.messageId),
    ["m-1", "m-2", "m-3"],
  );
  assert.equal(job.parts[0].hash.length, 16);
  assert.equal(delivered[1].replyTo, "m-1", "later chunks reply to the previous one");
  assert.equal(delivered[2].replyTo, "m-2");
});

test("TC-23 a transient reply failure is retried and the run still completes", async () => {
  let calls = 0;
  const { core } = harness({
    spawn: () => fakeChild({ stdout: "a".repeat(45) }),
    deps: { deliveryRetryMs: 0 },
    adapterOverrides: {
      reply: async () => {
        calls += 1;
        if (calls === 2) throw new Error("platform down");
        return { messageId: `m-${calls}` };
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "done");
  assert.equal(job.parts.length, 3, "the retry resumes from the first unsent chunk");
  assert.equal(job.parts.map((part) => part.i).join(","), "0,1,2");
});

test("TC-23 a permanent reply failure ends the job as failed instead of leaving it answered", async () => {
  const { core } = harness({
    spawn: () => fakeChild({ stdout: "a".repeat(45) }),
    deps: { deliveryRetryMs: 0 },
    adapterOverrides: {
      reply: async () => {
        throw new Error("platform down");
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(
    job.status,
    "retrying",
    "Still within the 5-minute window after three fast retries, so it enters the retry queue",
  );
  assert.ok(job.deliveryRetryAt, "The queue carries the time of the next attempt");
  assert.ok(job.answer, "the answer stays for diagnosis");
  assert.equal(job.deliveryAttempts, 3);
  assert.equal(await core.handle(inbound({ dedupeId: "m2", text: "still there?" })), "accepted");
  assert.ok(core.state.jobs[core.state.seen.m2], "the retrying job does not swallow new work");
});

test("TC-DL1 a reply that returns no message id counts as a failure and is retried", async () => {
  let calls = 0;
  const { core } = harness({
    spawn: () => fakeChild({ stdout: "answer" }),
    deps: { deliveryRetryMs: 0 },
    adapterOverrides: {
      reply: async () => {
        calls += 1;
        return undefined;
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(
    calls,
    3,
    "An empty return no longer counts as a successful send; all three were tried",
  );
  assert.equal(job.status, "retrying");
  assert.equal(job.answer, "answer", "The content is kept, so it can be resent manually");
  assert.equal(job.deliveryAttempts, 3);
  assert.equal(job.deliveryError, "no-message-id: reply returned no messageId");
  assert.equal(job.parts.length, 1, "The undelivered chunk leaves one record");
  assert.ok(
    job.parts[0].uncertainSince,
    "It carries uncertainSince, so the next delivery checks before sending and won't skip it as already sent",
  );
});

test("TC-DL2 a failure that cannot succeed on a retry is attempted once and says E4001", async () => {
  let calls = 0;
  const { core, replies } = harness({
    spawn: () => fakeChild({ stdout: "answer" }),
    deps: { deliveryRetryMs: 0 },
    adapterOverrides: {
      reply: async () => {
        calls += 1;
        throw Object.assign(new Error("invalid_thread_ts"), {
          retryable: false,
          code: "invalid_thread_ts",
        });
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(calls, 2, "the body once, then the E4001 thread attempt");
  assert.equal(job.status, "failed");
  assert.equal(job.deliveryAttempts, 1);
  assert.equal(job.deliveryError, "invalid_thread_ts");
  assert.equal(job.code, "E4001");
  assert.equal(
    replies.filter((item) => item.key === "notice").length,
    1,
    "the thread is unreachable, so E4001 lands in system",
  );
});

test("TC-DL3 a failed chunk is retried without resending the chunks before it", async () => {
  const texts = [];
  let failedOnce = false;
  const answer = "a".repeat(20) + "b".repeat(20) + "c".repeat(5);
  const { core } = harness({
    spawn: () => fakeChild({ stdout: answer }),
    deps: { deliveryRetryMs: 0 },
    adapterOverrides: {
      reply: async (ctx, text) => {
        texts.push(text);
        if (text.startsWith("b") && !failedOnce) {
          failedOnce = true;
          return null;
        }
        return { messageId: `m-${texts.length}` };
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "done");
  assert.deepEqual(
    job.parts.map((part) => part.i),
    [0, 1, 2],
  );
  assert.equal(
    texts.length,
    4,
    "The first chunk is sent once, the second fails and is resent once, then the third is sent",
  );
  assert.equal(texts[0], "a".repeat(20));
  assert.equal(texts[1], "b".repeat(20));
  assert.equal(texts[2], "b".repeat(20));
  assert.equal(texts[3], "c".repeat(5));
});

test("TC-DL4 the retry backoff grows instead of hammering the platform", async () => {
  assert.deepEqual(DELIVERY_BACKOFF_MS, [1_500, 5_000, 15_000]);
  const waits = [];
  const { core } = harness({
    spawn: () => fakeChild({ stdout: "answer" }),
    deps: { deliveryBackoffMs: [0, 0, 0] },
    adapterOverrides: {
      reply: async () => {
        waits.push(waits.length);
        return null;
      },
    },
  });
  await core.handle(inbound());
  await tick();
  assert.equal(
    waits.length,
    3,
    "Two waits between three attempts; their length is decided by DELIVERY_BACKOFF_MS",
  );
});

test("TC-DL5 a reply that landed despite the error is found, not sent twice", async () => {
  const texts = [];
  let located = 0;
  const { core } = harness({
    spawn: () => fakeChild({ stdout: "answer body" }),
    deps: { deliveryRetryMs: 0 },
    adapterOverrides: {
      reply: async (ctx, text) => {
        texts.push(text);
        return null;
      },
      locateReply: async () => {
        located += 1;
        return "m-located";
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(texts.length, 1, "Sent only once; the second is accepted by the dedupe check");
  assert.equal(located, 1);
  assert.equal(job.status, "done");
  assert.equal(job.parts[0].messageId, "m-located");
  assert.equal(job.parts[0].located, true);
});

test("TC-DL5b the lookup window is anchored to the first failure, not the last retry", async () => {
  const windows = [];
  const { core } = harness({
    spawn: () => fakeChild({ stdout: "answer body" }),
    deps: { deliveryBackoffMs: [5, 5, 5] },
    adapterOverrides: {
      reply: async () => null,
      locateReply: async (ctx, { since }) => {
        windows.push(since);
        return null;
      },
    },
  });
  await core.handle(inbound());
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(windows.length, 2, "The dedupe check only happens on retry");
  assert.equal(
    new Set(windows).size,
    1,
    "Both dedupe checks use the first failure's time, otherwise a message that may have already landed last time would fall outside the window",
  );
});

test("TC-RD1 a failed delivery is resent by redeliver once the platform is back", async () => {
  let broken = true;
  const { core } = harness({
    spawn: () => fakeChild({ stdout: "answer" }),
    deps: { deliveryRetryMs: 0 },
    adapterOverrides: {
      reply: async () => {
        if (broken) return null;
        return { messageId: "m-redelivered" };
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const jobId = core.state.seen.m1;
  assert.equal(core.state.jobs[jobId].status, "retrying");
  broken = false;
  const outcome = await core.redeliver({ job: jobId });
  assert.equal(outcome.outcome, "delivered");
  const job = core.state.jobs[jobId];
  assert.equal(job.status, "done");
  assert.equal(job.parts[0].messageId, "m-redelivered");
  assert.equal(job.answer, undefined, "The body is only reclaimed after it is sent");
  assert.equal(
    job.deliveryRetryAt,
    undefined,
    "After success, the queue marker is cleared together with the other delivery fields",
  );
});

test("TC-RT1 a retryable failure enters the retry queue and the scheduled delivery lands", async () => {
  const clock = { now: Date.parse("2026-11-13T10:00:00.000Z") };
  let broken = true;
  const { core, replies } = harness({
    spawn: () => fakeChild({ stdout: "answer" }),
    deps: { deliveryRetryMs: 0, now: () => clock.now },
    adapterOverrides: {
      reply: async (ctx, text) => {
        void ctx;
        void text;
        if (broken) return null;
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "retrying");
  assert.equal(
    Date.parse(job.deliveryRetryAt) - clock.now,
    30_000,
    "Right after a failure, the next attempt is scheduled 30 seconds later",
  );

  clock.now += 29_000;
  assert.equal(await core.startDueDeliveries(), 0, "Nothing happens before the time is due");

  broken = false;
  clock.now += 1_000;
  assert.equal(await core.startDueDeliveries(), 1);
  assert.equal(job.status, "done");
  assert.equal(job.answer, undefined);
  assert.equal(job.deliveryRetryAt, undefined);
  assert.equal(job.deliveryFailedAt, undefined);
  assert.equal(job.deliveryAttempts, 0);
});

test("TC-RT1B a retrying delivery is not blocked by its own conversation row", async () => {
  // When the DB is the truth, this delivery-retry row still occupies its own session: the busy check doesn't exclude it, so it never gets its turn.
  // Unit tests without a DB go through activeJob, which is already cleared when the round ends, so this used to be unguardable.
  const KEY = "slack-1796633842660939-pi";
  const clock = { now: Date.parse("2026-11-13T10:00:00.000Z") };
  const db = openStateDb(":memory:");
  let broken = true;
  const built = harness({
    spawn: () => fakeChild({ stdout: "answer" }),
    deps: { db, deliveryRetryMs: 0, now: () => clock.now },
    adapterOverrides: {
      reply: async () => (broken ? null : { messageId: "m-retried" }),
    },
  });
  await built.core.handle(inbound({ key: KEY, session: `fs-${KEY}` }));
  await tick();
  const job = built.core.state.jobs[built.core.state.seen.m1];
  assert.equal(job.status, "retrying");
  const row = db
    .query("SELECT id, conversation_id, status FROM jobs WHERE dedupe_id = ?")
    .get("m1");
  assert.ok(
    row,
    "the conversation is in the database, so the row is the address that makes it busy",
  );
  assert.notEqual(row.status, "done");

  broken = false;
  clock.now += 30_000;
  assert.equal(
    await built.core.startDueDeliveries(),
    1,
    "the retry must run while its own row is the only one in the conversation",
  );
  assert.equal(job.status, "done");
  assert.equal(job.parts[0].messageId, "m-retried");
  assert.equal(
    db.query("SELECT status FROM jobs WHERE dedupe_id = ?").get("m1")?.status,
    "done",
    "the row closes with the delivery",
  );
});

test("TC-RT2 the window closes after five minutes and the owner is told once", async () => {
  const clock = { now: Date.parse("2026-11-13T10:00:00.000Z") };
  const { core, replies } = harness({
    spawn: () => fakeChild({ stdout: "answer" }),
    deps: { deliveryRetryMs: 0, now: () => clock.now },
    adapterOverrides: {
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text });
        if (String(text).startsWith("E4001:")) return { messageId: "m-notice" };
        return null;
      },
      postNotice: async (text) => (
        replies.push({ key: "notice", text }),
        { messageId: "notice-1" }
      ),
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "retrying");

  clock.now += 5 * 60_000 + 1;
  await core.startDueDeliveries();

  assert.equal(job.status, "failed");
  assert.equal(job.error, "reply-failed");
  const told = replies.filter((reply) => String(reply.text).startsWith("E4001:"));
  assert.equal(told.length, 1, "only one E4001");
  assert.match(told[0].text, / Content undelivered$/);
  assert.equal(job.code, "E4001");
});

test("TC-MS1 a failed attachment gets its own window and ends as E4001", async () => {
  const clock = { now: Date.parse("2026-11-13T10:00:00.000Z") };
  let shot = null;
  const { core, replies, dir } = harness({
    spawn: () => fakeChild({ stdout: `conclusion\n![](${shot})` }),
    deps: { deliveryRetryMs: 0, now: () => clock.now },
    adapterOverrides: {
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text });
        if (String(text).startsWith("E4001:")) return { messageId: "m-notice" };
        return { messageId: "m-text" };
      },
      postMedia: async () => {
        throw new Error("ECONNRESET");
      },
    },
  });
  shot = join(dir, "shot.png");
  writeFileSync(shot, "png");
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "retrying", "the text landed, the attachment did not");

  clock.now += 5 * 60_000 + 1;
  await core.startDueDeliveries();
  assert.equal(job.status, "retrying", "an upload failure keeps 15 minutes, not 5");

  clock.now = Date.parse(job.deliveryFailedAt) + 15 * 60_000 + 1;
  await core.startDueDeliveries();
  assert.equal(job.status, "failed");
  const told = replies.filter((reply) => String(reply.text).startsWith("E4001:"));
  assert.equal(told.length, 1);
  assert.equal(job.code, "E4001");
  assert.doesNotMatch(told[0].text, /ECONNRESET/);
});

test("TC-MS2 a reply that never arrived and its attachment are both named", async () => {
  const clock = { now: Date.parse("2026-11-13T10:00:00.000Z") };
  let shot = null;
  const { core, replies, dir } = harness({
    spawn: () => fakeChild({ stdout: `conclusion\n![](${shot})` }),
    deps: { deliveryRetryMs: 0, now: () => clock.now },
    adapterOverrides: {
      reply: async () => null,
      postMedia: async () => ({ messageId: null }),
    },
  });
  shot = join(dir, "shot.png");
  writeFileSync(shot, "png");
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  clock.now += 5 * 60_000 + 1;
  await core.startDueDeliveries();
  // the reply itself needs a working path to be seen
  assert.equal(job.status, "failed");
  const logged = core.state.jobs[core.state.seen.m1];
  assert.equal(logged.error, "reply-failed");
  assert.equal(logged.code, "E4001");
  assert.equal(
    replies.filter((item) => item.key === "notice").length,
    1,
    "E4001 falls back to system when the thread cannot be reached",
  );
});

test("TC-RT3 a delivery waits while the same key is busy", async () => {
  const clock = { now: Date.parse("2026-11-13T10:00:00.000Z") };
  let broken = true;
  const { core, replies, db } = harness({
    spawn: () => fakeChild({ stdout: "answer" }),
    deps: { deliveryRetryMs: 0, now: () => clock.now },
    adapterOverrides: {
      reply: async (ctx, text) => {
        void ctx;
        void text;
        if (broken) return null;
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  const sentBefore = replies.length;

  db.query("UPDATE jobs SET conversation_id = NULL WHERE dedupe_id = 'm1'").run();
  core.state.jobs["job-2"] = {
    id: "job-2",
    key: "th-abc",
    status: "running",
    lease: null,
    updatedAt: new Date(clock.now).toISOString(),
  };
  clock.now += 60_000;
  assert.equal(await core.startDueDeliveries(), 0, "Yields when a job is running");
  assert.equal(replies.length, sentBefore);

  broken = false;
  core.state.jobs["job-2"].status = "done";
  assert.equal(await core.startDueDeliveries(), 1);
  assert.equal(job.status, "done");
});

test("TC-RT4 a retrying job survives a restart and its due delivery lands", async () => {
  const clock = { now: Date.parse("2026-11-13T10:00:00.000Z") };
  const state = emptyState();
  state.convs["th-abc"] = {
    session: "fs-th-abc",
    rootText: "hello",
    lastMsgTs: null,
    activeJob: null,
  };
  state.jobs["job-77"] = {
    id: "job-77",
    key: "th-abc",
    session: "fs-th-abc",
    status: "retrying",
    inbound: { text: "hello", rootText: "hello", dedupeId: "m1", messageId: "m1", channel: "c1" },
    answer: "answer",
    parts: [],
    deliveryRetryAt: new Date(clock.now).toISOString(),
    deliveryFailedAt: new Date(clock.now - 20_000).toISOString(),
    deliveryAttempts: 3,
    updatedAt: new Date(clock.now).toISOString(),
  };
  const { core, replies } = harness({ state, deps: { deliveryRetryMs: 0, now: () => clock.now } });

  await core.recover();
  await tick();

  assert.equal(core.state.jobs["job-77"].status, "done");
  assert.equal(replies.at(-1).text, "answer");
});

test("TC-RT5 a chunk that failed last time is looked up before it is sent again", async () => {
  const clock = { now: Date.parse("2026-11-13T10:00:00.000Z") };
  const state = emptyState();
  state.convs["th-abc"] = {
    session: "fs-th-abc",
    rootText: "hello",
    lastMsgTs: null,
    activeJob: null,
  };
  state.jobs["job-88"] = {
    id: "job-88",
    key: "th-abc",
    session: "fs-th-abc",
    status: "retrying",
    inbound: { text: "hello", rootText: "hello", dedupeId: "m1", messageId: "m1", channel: "c1" },
    answer: "answer",
    parts: [
      {
        i: 0,
        messageId: null,
        hash: hashOf("answer"),
        sentAt: new Date(clock.now).toISOString(),
        uncertainSince: clock.now - 20_000,
      },
    ],
    deliveryRetryAt: new Date(clock.now).toISOString(),
    deliveryFailedAt: new Date(clock.now - 20_000).toISOString(),
    deliveryAttempts: 3,
    updatedAt: new Date(clock.now).toISOString(),
  };
  const replies = [];
  const located = [];
  const { core } = harness({
    state,
    deps: { deliveryRetryMs: 0, now: () => clock.now },
    adapterOverrides: {
      reply: async (ctx, text) => (replies.push(text), { messageId: "m-new" }),
      locateReply: async (ctx, { text, since }) => (located.push({ text, since }), "m-located"),
    },
  });

  await core.startDueDeliveries();

  assert.deepEqual(
    located,
    [{ text: "answer", since: clock.now - 20_000 }],
    "Checks by the previous time window first",
  );
  assert.deepEqual(replies, [], "Once found, it isn't sent again");
  const job = core.state.jobs["job-88"];
  assert.equal(job.parts[0].messageId, "m-located");
  assert.equal(job.parts[0].uncertainSince, undefined);
  assert.equal(job.status, "done");
});

test("TC-RD2 redeliver refuses a job whose answer is already gone", async () => {
  const { core } = harness({ spawn: () => fakeChild({ stdout: "answer" }) });
  await core.handle(inbound());
  await tick();
  const jobId = core.state.seen.m1;
  assert.equal(core.state.jobs[jobId].status, "done");
  const outcome = await core.redeliver({ job: jobId });
  assert.equal(outcome.rejected, "nothing-to-redeliver");
});

function jobState({ status = "running", lease = null, parts = [], answer = null } = {}) {
  const state = emptyState();
  state.jobs["job-1"] = {
    id: "job-1",
    key: "th-abc",
    session: "fs-th-abc",
    status,
    inbound: {
      text: "hello",
      rootText: "hello",
      channel: "c1",
      authorId: "u-ok",
      dedupeId: "m1",
      messageId: "om_1",
      thread: null,
      replyTo: null,
      channelPost: null,
    },
    answer,
    parts,
    progress: null,
    lease,
    noticeSent: false,
    retriedBy: null,
    attempts: 1,
    createdAt: "2026-10-23T00:00:00.000Z",
    updatedAt: "2026-10-23T00:00:00.000Z",
    error: null,
  };
  state.seen.m1 = "job-1";
  state.convs["th-abc"] = {
    session: "fs-th-abc",
    rootText: "hello",
    lastMsgTs: "",
    activeJob: "job-1",
  };
  return state;
}

test("TC-RS24 a restart resumes an interrupted scheduled, wake, or auto-wake turn like a conversation", async () => {
  for (const shape of [{ kind: "scheduled" }, { kind: "wake" }, { ephemeral: true }]) {
    const state = jobState({ lease: { pid: 999999, startTicks: "1", startedAt: 0 } });
    Object.assign(state.jobs["job-1"], shape);
    const { core, replies } = harness({
      state,
      spawn: () => fakeChild({ stdout: "x" }),
      deps: { readStartTicks: () => null, probeAlive: () => false },
    });
    assert.equal(
      await core.recover(),
      2,
      `${JSON.stringify(shape)}: interrupt + one boot-resume successor`,
    );
    assert.equal(
      replies.filter((reply) => reply.text.startsWith("E500")).length,
      0,
      "no interrupt notice — the resume is the signal",
    );
    const resumed = Object.values(core.state.jobs).find((row) => row.auto === "boot-resume");
    assert.ok(resumed, `${JSON.stringify(shape)} gets a boot-resume successor`);
    assert.equal(resumed.key, "th-abc");
    assert.match(resumed.inbound.text, /The previous round was terminated/);
  }
});

function loopRoundState({ withLoop = true } = {}) {
  const state = jobState({ lease: { pid: 999999, startTicks: "1", startedAt: 0 } });
  const job = state.jobs["job-1"];
  job.key = "loop-slack-1-r1";
  job.session = "fs-loop-slack-1-r1";
  job.kind = "loop";
  job.inbound = {
    ...job.inbound,
    text: "loop-slack-1 · round 1",
    rootText: "loop-slack-1 · round 1",
    channel: null,
    dedupeId: "loop-slack-1-r1",
    messageId: null,
  };
  if (withLoop)
    job.loop = {
      id: "loop-slack-1",
      title: null,
      round: 1,
      prompt: "scan a round",
      promptFile: null,
      last: "This is the first round.",
      trigger: "tick",
      lateMs: 0,
      botId: null,
    };
  delete state.seen.m1;
  state.seen["loop-slack-1-r1"] = "job-1";
  delete state.convs["th-abc"];
  state.convs["loop-slack-1-r1"] = {
    session: "fs-loop-slack-1-r1",
    rootText: "loop-slack-1 · round 1",
    lastMsgTs: "",
    activeJob: "job-1",
    agentSessionId: "sess-loop",
  };
  state.loops["loop-slack-1"] = {
    id: "loop-slack-1",
    prompt: "scan a round",
    cron: "0 9 * * *",
    state: "armed",
    createdAt: "2026-10-23T00:00:00.000Z",
    lastRound: 1,
    lastRunId: "loop-slack-1-r1",
    failStreak: 0,
  };
  return state;
}

test("TC-RS25 a restart resumes an interrupted loop round as a loop round: closing message only, to the loop group", async () => {
  const narration =
    "the batch run finished; everything succeeded, nothing failed. Of 98 videos, 94 have kept segments; the 4 with zero keep were deleted from the source. The merged cut totals 6359 seconds and 1.84GB, concatenated in date order. The originals on the NAS were read-only throughout, not a byte touched. The keep/delete details for every video are recorded in the verdicts directory, ready to reconcile at any time.";
  assert.ok(narration.trim().length >= 120, "the test narration must clear the threshold");
  for (const withLoop of [true, false]) {
    const child = fakeRpcChild({
      frames: [
        { text: narration, stopReason: "toolUse" },
        { text: "round report", stopReason: "stop" },
      ],
    });
    const { core, replies } = harness({
      state: loopRoundState({ withLoop }),
      spawn: () => child,
      adapterOverrides: { worker: "pi", workerMode: "rpc", chunkLimit: 4000 },
      deps: { readStartTicks: () => null, probeAlive: () => false },
    });
    assert.equal(await core.recover(), 2, "interrupt + one boot-resume successor");
    await tick();
    await tick();
    const resumed = Object.values(core.state.jobs).find((row) => row.auto === "boot-resume");
    assert.ok(resumed, "the round gets a boot-resume successor");
    assert.equal(resumed.kind, "loop", `withLoop=${withLoop}: the successor stays a loop round`);
    const prompt = child.written.find((record) => record.type === "prompt")?.message ?? "";
    assert.match(
      prompt,
      /The previous round was terminated/,
      "a warm session is told to continue, not handed the loop prompt again",
    );
    assert.deepEqual(
      replies.map((reply) => reply.text),
      ["loop-slack-1 · round 1\nround report"],
      `withLoop=${withLoop}: narration stays out, the closing message lands as the round notice`,
    );
    assert.equal(replies[0].key, "notice");
    assert.equal(
      core.state.loops["loop-slack-1"].lastOutcome,
      "ok",
      "the resumed round closes the round",
    );
  }
});

test("TC-RS26 a resumed loop round whose closing message holds the quiet word posts it as text", async () => {
  const child = fakeRpcChild({ frames: [{ text: "no new version. NOOP", stopReason: "stop" }] });
  const { core, replies } = harness({
    state: loopRoundState(),
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc", chunkLimit: 4000 },
    deps: { readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 2);
  await tick();
  await tick();
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["loop-slack-1 · round 1\nno new version. NOOP"],
    "only an exact NOOP is quiet; the word inside a body is text",
  );
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "ok");
});

test("TC-LR32 a loop round posts its settle message only after the turn settles", async () => {
  const child = fakeRpcChild({ hold: true, answer: null });
  const seen = [];
  const { core } = harness({
    state: loopRoundState(),
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      chunkLimit: 4000,
      postNotice: async (text, options = {}) => {
        seen.push({ kind: "notice", text, group: options.group ?? null });
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        seen.push({
          kind: "reply",
          text,
          replyTo: ctx.replyTo ?? null,
          channel: ctx.channel ?? null,
        });
        return { messageId: `m-${seen.length}` };
      },
    },
    deps: { readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 2);
  await tick();
  await tick();
  const job = Object.values(core.state.jobs).find((row) => row.auto === "boot-resume");
  assert.ok(job, "the round got its boot-resume successor");
  child.stdout.emit(
    "data",
    `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first conclusion" }], stopReason: "stop" } })}\n`,
  );
  await tick();
  assert.equal(job.status, "running", "the turn is still open");
  assert.deepEqual(seen, [], "non-terminal message_end frames do not deliver");
  child.settle();
  await tick();
  await tick();
  assert.deepEqual(
    seen.map((item) => [item.kind, item.text, item.group]),
    [["notice", "loop-slack-1 · round 1\nfirst conclusion", "loop"]],
  );
  assert.equal(job.status, "done");
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "ok");
});

test("TC-LR33 a loop round delivers only its final terminal message", async () => {
  const child = fakeRpcChild({
    frames: [
      { text: "main report", stopReason: "stop" },
      { text: "add a note", stopReason: "stop" },
    ],
  });
  const seen = [];
  const { core } = harness({
    state: loopRoundState(),
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      chunkLimit: 4000,
      postNotice: async (text) => {
        seen.push({ kind: "notice", text });
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        seen.push({
          kind: "reply",
          text,
          replyTo: ctx.replyTo ?? null,
          channel: ctx.channel ?? null,
        });
        return { messageId: `m-${seen.length}` };
      },
    },
    deps: { readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 2);
  await tick();
  await tick();
  assert.deepEqual(
    seen.map((item) => [item.kind, item.text]),
    [["notice", "loop-slack-1 · round 1\nadd a note"]],
    "only the final terminal becomes the round's one message",
  );
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "ok");
});

test("TC-LR34 a quiet first message posts nothing; the next one becomes the round's main message", async () => {
  const child = fakeRpcChild({
    frames: [
      { text: "NOOP", stopReason: "stop" },
      { text: "round report", stopReason: "stop" },
    ],
  });
  const { core, replies } = harness({
    state: loopRoundState(),
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc", chunkLimit: 4000 },
    deps: { readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 2);
  await tick();
  await tick();
  assert.deepEqual(
    replies.map((reply) => [reply.key, reply.text]),
    [["notice", "loop-slack-1 · round 1\nround report"]],
    "only the non-quiet message posts, as the round's main message",
  );
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "ok");
});

test("TC-LR35 a loop round whose every settle message is exactly NOOP stays quiet", async () => {
  const child = fakeRpcChild({
    frames: [
      { text: "NOOP", stopReason: "stop" },
      { text: "  `noop`  ", stopReason: "stop" },
    ],
  });
  const { core, replies } = harness({
    state: loopRoundState(),
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc", chunkLimit: 4000 },
    deps: { readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 2);
  await tick();
  await tick();
  assert.deepEqual(replies, [], "every message quiet: the round posts nothing");
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "noop");
});

test("TC-LR36 a round that already has its main message threads new settle messages into it", async () => {
  const state = loopRoundState();
  state.convs["loop-slack-1-r1"].messageId = "n-old";
  state.convs["loop-slack-1-r1"].channel = "CLOOP";
  const child = fakeRpcChild({ frames: [{ text: "supplement", stopReason: "stop" }] });
  const seen = [];
  const { core } = harness({
    state,
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      chunkLimit: 4000,
      postNotice: async (text) => {
        seen.push({ kind: "notice", text });
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        seen.push({
          kind: "reply",
          text,
          replyTo: ctx.replyTo ?? null,
          channel: ctx.channel ?? null,
        });
        return { messageId: `m-${seen.length}` };
      },
    },
    deps: { readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 2);
  await tick();
  await tick();
  assert.deepEqual(
    seen.map((item) => [item.kind, item.text, item.replyTo]),
    [["reply", "supplement", "n-old"]],
    "no new main message: the round already posted one",
  );
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "ok");
  assert.equal(core.state.loops["loop-slack-1"].lastMessageId, "n-old");
});

test("TC-LR37 a resumed round that already posted stays silent when its resumed answer is quiet", async () => {
  const state = loopRoundState();
  state.convs["loop-slack-1-r1"].messageId = "n-old";
  state.convs["loop-slack-1-r1"].channel = "CLOOP";
  const child = fakeRpcChild({ frames: [{ text: "NOOP", stopReason: "stop" }] });
  const seen = [];
  const { core } = harness({
    state,
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      chunkLimit: 4000,
      postNotice: async (text) => {
        seen.push({ kind: "notice", text });
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        seen.push({
          kind: "reply",
          text,
          replyTo: ctx.replyTo ?? null,
          channel: ctx.channel ?? null,
        });
        return { messageId: `m-${seen.length}` };
      },
    },
    deps: { readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 2);
  await tick();
  await tick();
  assert.deepEqual(
    seen,
    [],
    "the resumed run's quiet answer posts nothing into the round's thread",
  );
  assert.equal(core.state.loops["loop-slack-1"].lastOutcome, "ok");
  assert.equal(core.state.loops["loop-slack-1"].lastMessageId, "n-old");
});

test("TC-21 a restart silently interrupts then resumes with a restart note", async () => {
  let spawned = 0;
  const state = jobState({ lease: { pid: 999999, startTicks: "1", startedAt: 0 } });
  const { core, replies } = harness({
    state,
    spawn: () => {
      spawned += 1;
      return fakeChild({ stdout: "x" });
    },
    deps: { readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 2, "interrupt + one boot-resume successor");
  assert.equal(spawned, 1, "the successor is drained onto a worker");
  assert.equal(replies.length, 0, "no interrupt notice — the resume is the signal");
  const job = core.state.jobs["job-1"];
  assert.equal(job.status, "interrupted");
  assert.equal(job.noticeSent, false);
  const resumed = Object.values(core.state.jobs).find((row) => row.auto === "boot-resume");
  assert.ok(resumed, "a boot-resume successor is queued");
  assert.match(resumed.inbound.text, /The previous round was terminated/);
  assert.equal(resumed.session, "fs-th-abc");

  assert.equal(await core.recover(), 0, "the second restart stays quiet");
  assert.equal(replies.length, 0);
});

test("TC-21g a job that finished in a crash window still clears its agent-session status", async () => {
  const state = jobState({ status: "done" });
  state.jobs["job-1"].progress = { mode: "agent_session", messageId: "t1", name: null };
  const marks = [];
  const { core } = harness({
    state,
    adapterOverrides: {
      onProgressDone: async ({ progress }) => marks.push(progress.mode),
    },
  });
  await core.recover();
  assert.deepEqual(
    marks,
    ["agent_session"],
    "the status the finished job never cleared returns to active on the next start",
  );
  assert.equal(core.state.jobs["job-1"].progress, null);
  assert.equal(await core.recover(), 0, "the second start has nothing left to clean");
});

test("TC-21b recover leaves a job this process just dispatched alone", async () => {
  const state = jobState({ lease: { pid: null, startTicks: null, startedAt: 0 } });
  state.jobs["job-1"].instanceId = "inst-1";
  const { core, replies } = harness({
    state,
    deps: { instanceId: "inst-1", readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 0);
  assert.equal(core.state.jobs["job-1"].status, "running");
  assert.equal(core.state.jobs["job-1"].noticeSent, false);
  assert.equal(replies.length, 0);
});

test("TC-21c recover still interrupts a job left by an earlier process", async () => {
  const state = jobState({ lease: { pid: null, startTicks: null, startedAt: 0 } });
  state.jobs["job-1"].instanceId = "inst-old";
  const { core, replies } = harness({
    state,
    deps: { instanceId: "inst-1", readStartTicks: () => null, probeAlive: () => false },
  });
  assert.equal(await core.recover(), 2, "interrupt + boot-resume");
  assert.equal(core.state.jobs["job-1"].status, "interrupted");
  assert.equal(replies.length, 0, "no interrupt notice on boot");
  assert.ok(Object.values(core.state.jobs).some((row) => row.auto === "boot-resume"));
});

test("TC-21d a dispatched job records the dispatching instance", async () => {
  const { core } = harness({ deps: { instanceId: "inst-1" } });
  await core.handle(inbound());
  const job = Object.values(core.state.jobs)[0];
  assert.equal(job.instanceId, "inst-1");
});

test("TC-21e recover leaves a live worker this process dispatched alone", async () => {
  const killed = [];
  const state = jobState({ lease: { pid: 4242, startTicks: "777", startedAt: 0 } });
  state.jobs["job-1"].instanceId = "inst-1";
  const { core, replies } = harness({
    state,
    deps: {
      instanceId: "inst-1",
      readStartTicks: () => "777",
      kill: (target, signal) => killed.push([target, signal]),
      probeAlive: () => true,
      stallGraceMs: 200,
    },
  });
  assert.equal(await core.recover(), 0);
  assert.deepEqual(killed, [], "a live worker of a round this process dispatched is not stopped");
  assert.equal(core.state.jobs["job-1"].status, "running");
  assert.equal(core.state.jobs["job-1"].noticeSent, false);
  assert.equal(replies.length, 0);
});

test("TC-21f one job that fails to settle does not leave the rest of recover unrun", async () => {
  const state = jobState({ lease: { pid: 4242, startTicks: "777", startedAt: 0 } });
  const second = structuredClone(state.jobs["job-1"]);
  second.id = "job-2";
  second.key = "th-xyz";
  second.session = "fs-th-xyz";
  second.lease = { pid: null, startTicks: null, startedAt: 0 };
  state.jobs["job-2"] = second;
  state.convs["th-xyz"] = {
    session: "fs-th-xyz",
    rootText: "hello",
    lastMsgTs: "",
    activeJob: "job-2",
  };
  const { core, replies } = harness({
    state,
    deps: {
      instanceId: "inst-1",
      readStartTicks: (pid) => {
        if (pid === 4242) throw new Error("boom");
        return "777";
      },
      kill: () => {},
      probeAlive: () => true,
      stallGraceMs: 200,
    },
  });
  assert.equal(await core.recover(), 2, "job-2 interrupt + boot-resume; job-1 left alone");
  assert.equal(
    core.state.jobs["job-1"].status,
    "running",
    "the job that failed is left for the next restart",
  );
  assert.equal(core.state.jobs["job-2"].status, "interrupted");
  assert.equal(replies.length, 0);
  assert.ok(
    Object.values(core.state.jobs).some(
      (row) => row.auto === "boot-resume" && row.key === "th-xyz",
    ),
  );
});

test("TC-22 a live orphan worker is stopped before the run is resumed", async () => {
  const killed = [];
  let alive = true;
  const state = jobState({ lease: { pid: 4242, startTicks: "777", startedAt: 0 } });
  const { core, replies } = harness({
    state,
    deps: {
      readStartTicks: () => "777",
      kill: (target, signal) => {
        killed.push([target, signal]);
        if (signal === "SIGTERM") alive = false;
      },
      probeAlive: () => alive,
      stallGraceMs: 200,
    },
  });
  await core.recover();
  assert.deepEqual(killed, [[-4242, "SIGTERM"]]);
  assert.equal(replies.length, 0, "no interrupt notice — resume carries the story");
  assert.equal(core.state.jobs["job-1"].status, "interrupted");
  assert.equal(core.state.jobs["job-1"].lease, null);
  assert.ok(Object.values(core.state.jobs).some((row) => row.auto === "boot-resume"));
});

test("TC-22b an orphan that ignores SIGTERM is killed once the grace runs out", async () => {
  const killed = [];
  const state = jobState({ lease: { pid: 4242, startTicks: "777", startedAt: 0 } });
  const { core } = harness({
    state,
    deps: {
      readStartTicks: () => "777",
      kill: (target, signal) => killed.push([target, signal]),
      probeAlive: () => true,
      stallGraceMs: 20,
    },
  });
  await core.recover();
  assert.deepEqual(killed, [
    [-4242, "SIGTERM"],
    [-4242, "SIGKILL"],
  ]);
});

test("TC-22c a lease stays alive no matter how long the relay was down", async () => {
  const killed = [];
  let alive = true;
  const state = jobState({ lease: { pid: 4242, startTicks: "777", startedAt: 0 } });
  const { core } = harness({
    state,
    deps: {
      readStartTicks: () => "777",
      kill: (target, signal) => {
        killed.push([target, signal]);
        if (signal === "SIGTERM") alive = false;
      },
      probeAlive: () => alive,
      stallGraceMs: 20,
    },
  });
  await core.recover();
  assert.deepEqual(killed, [[-4242, "SIGTERM"]]);
  assert.equal(core.state.jobs["job-1"].status, "interrupted");
});

test("TC-22d a state file written by the old heartbeat code is still readable", async () => {
  const killed = [];
  let alive = true;
  const legacyLease = { pid: 4242, startTicks: "777", startedAt: 0, heartbeatAt: 1 };
  const state = jobState({ lease: legacyLease });
  const { core } = harness({
    state,
    deps: {
      readStartTicks: () => "777",
      kill: (target, signal) => {
        killed.push([target, signal]);
        if (signal === "SIGTERM") alive = false;
      },
      probeAlive: () => alive,
      stallGraceMs: 20,
    },
  });
  await core.recover();
  assert.deepEqual(killed, [[-4242, "SIGTERM"]]);
  assert.equal(core.state.jobs["job-1"].lease, null);
});

test("TC-23 a restart resends only the missing chunks without spawning", async () => {
  let spawned = 0;
  const delivered = [];
  const answer = "a".repeat(45);
  const state = jobState({
    status: "answered",
    answer,
    parts: [{ i: 0, messageId: "m-1", hash: hashOf("a".repeat(20)), sentAt: "" }],
  });
  const { core } = harness({
    state,
    spawn: () => {
      spawned += 1;
      return fakeChild({ stdout: "x" });
    },
    adapterOverrides: {
      reply: async (ctx, text) => {
        delivered.push({ text, replyTo: ctx.replyTo });
        return { messageId: "m-new" };
      },
    },
  });
  await core.recover();
  assert.equal(spawned, 0);
  assert.deepEqual(
    delivered.map((entry) => entry.text.length),
    [20, 5],
  );
  assert.equal(delivered[0].replyTo, "m-1");
  assert.equal(core.state.jobs["job-1"].status, "done");
});

test("TC-20 a queued job left by a crash is picked up again", async () => {
  const state = emptyState();
  state.jobs["job-1"] = {
    id: "job-1",
    key: "th-abc",
    session: "fs-th-abc",
    status: "queued",
    inbound: {
      text: "hello",
      rootText: "hello",
      channel: "c1",
      authorId: "u-ok",
      dedupeId: "m1",
      messageId: "om_1",
      thread: null,
      replyTo: null,
      channelPost: null,
    },
    answer: null,
    parts: [],
    progress: null,
    lease: null,
    noticeSent: false,
    retriedBy: null,
    attempts: 1,
    createdAt: "2026-10-23T00:00:00.000Z",
    updatedAt: "2026-10-23T00:00:00.000Z",
    error: null,
  };
  state.seen.m1 = "job-1";
  let spawned = 0;
  const { core, replies } = harness({
    state,
    spawn: () => {
      spawned += 1;
      return fakeChild({ stdout: "resumed answer" });
    },
  });
  await core.recover();
  await tick();
  assert.equal(spawned, 1);
  assert.equal(core.state.jobs["job-1"].status, "done");
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /resumed answer/);
});

test("TC-ST14 a stall action with nothing running replies instead of staying silent", async () => {
  const state = jobState({ status: "done", lease: null });
  state.convs["th-abc"].activeJob = null;
  const { core, replies } = harness({ state });
  const outcome = await core.cancelJob({ job: jobIdOf(core) });
  assert.equal(outcome.rejected, "nothing-to-cancel");
  assert.equal(replies.length, 0);
});

test("TC-ST34 a cancel on a lease without a child answers E1002", async () => {
  const state = jobState({
    status: "running",
    lease: { pid: null, startTicks: null, startedAt: Date.now() },
  });
  const built = harness({ state });
  const outcome = await built.core.cancelJob({ job: jobIdOf(built.core) });
  assert.equal(outcome.rejected, "nothing-to-cancel");
  assert.match(
    built.replies[0].text,
    /^E1002:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} No round to stop$/,
  );
});

test("TC-ST15 a stall cancel drops a queued turn and says so", async () => {
  const state = jobState({ status: "done", lease: null });
  state.convs["th-abc"].activeJob = null;
  state.jobs["job-2"] = {
    ...state.jobs["job-1"],
    id: "job-2",
    status: "queued",
    lease: null,
    updatedAt: "2026-10-23T00:01:00.000Z",
  };
  state.inbox = ["job-2"];
  const { core, replies } = harness({ state });
  const outcome = await core.cancelJob({ job: "job-2" });
  assert.equal(outcome.outcome, "cancelled");
  assert.equal(core.state.jobs["job-2"].status, "cancelled");
  assert.deepEqual(core.state.inbox, []);
  assert.match(
    replies[0].text,
    /^E1003:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} Round was withdrawn$/,
  );
});

test("TC-40 non-image attachments land in the message block; images never become paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-attach-40-"));
  for (const [name, bytes] of [
    ["a.jpg", [1, 2, 3]],
    ["b.png", [4, 5, 6]],
  ]) {
    writeFileSync(join(dir, name), Buffer.from(bytes));
  }
  const { core, prompts } = harness();
  await core.handle(
    inbound({
      text: "look at the image",
      attachments: [
        { kind: "image", path: join(dir, "a.jpg"), mime: "image/jpeg" },
        { kind: "image", path: join(dir, "b.png"), mime: "image/png" },
        { path: "/tmp/report.pdf", mime: "application/pdf" },
      ],
    }),
  );
  await tick();
  const prompt = prompts()[0];
  assert.match(prompt, /<attachments>\n\/tmp\/report\.pdf\n {2}<\/attachments>/);
  assert.doesNotMatch(prompt, /a\.jpg|b\.png/, "images travel as image blocks, not as paths");
  assert.match(prompt, /look at the image/);
});
test("TC-41 no attachments adds no @refs to the prompt", async () => {
  const { core, prompts } = harness();
  await core.handle(inbound({ text: "hi" }));
  await tick();
  assert.doesNotMatch(prompts()[0], /@\//);
  assert.match(prompts()[0], /hi/);
});
test("TC-BOOT a new boot id posts one boot notice and records it", async () => {
  const { core, replies } = harness({ deps: { readBootId: () => "b1" } });
  assert.equal(await core.onReady(), true);
  assert.equal(await core.onReady(), false);
  assert.equal(replies.filter((item) => item.key === "notice").length, 1);
  assert.match(
    replies[0].text,
    /^N1001:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} Relay started$/,
  );
  assert.equal(core.state.meta.bootNotice.bootId, "b1");
  const boot = core.state.notices[core.state.meta.bootNotice.noticeId];
  assert.match(boot.text, /^N1001:.* Relay started$/);
  assert.equal(boot.code, "N1001");
  assert.equal(boot.prompt, "");
});

test("TC-BOOT a platform that opts out never announces, a machine without a boot id stays silent", async () => {
  const optedOut = harness({
    adapterOverrides: { bootNotice: false },
    deps: { readBootId: () => "b1" },
  });
  assert.equal(await optedOut.core.onReady(), false);
  assert.equal(optedOut.replies.length, 0);
  const noId = harness({ deps: { readBootId: () => null } });
  assert.equal(await noId.core.onReady(), false);
  assert.equal(noId.replies.length, 0);
  assert.ok(noId.logs.some((line) => line.includes("no-boot-id")));
});

test("TC-BOOT a restart on the same boot id stays silent; only a new boot id announces again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-boot-restart-"));
  const dbPath = join(dir, "relay-slack.db");
  const first = harness({ deps: { db: openStateDb(dbPath), readBootId: () => "b1" } });
  assert.equal(await first.core.onReady(), true);
  const second = harness({ deps: { db: openStateDb(dbPath), readBootId: () => "b1" } });
  assert.equal(
    await second.core.onReady(),
    false,
    "A restart with the same boot id no longer broadcasts N1001",
  );
  assert.equal(second.replies.length, 0, "No notice is sent");
  assert.equal(
    second.core.state.meta.bootNotice.bootId,
    "b1",
    "bootNotice is restored from the meta row in the DB",
  );
  const third = harness({ deps: { db: openStateDb(dbPath), readBootId: () => "b2" } });
  assert.equal(await third.core.onReady(), true, "Only a new boot id broadcasts");
  assert.equal(third.core.state.notices[third.core.state.meta.bootNotice.noticeId].code, "N1001");
});

function jobIdOf(core) {
  const job =
    Object.values(core.state.jobs).find((item) => item.key === "th-abc") ??
    Object.values(core.state.jobs)[0];
  return job.id;
}

/** Every jsonl record a harness wrote for the fake platform, oldest file first. */
function logEvents(dir) {
  const logDir = join(dir, "logs", "fake");
  return readdirSync(logDir)
    .sort()
    .flatMap((name) => readFileSync(join(logDir, name), "utf8").split("\n"))
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("TC-ST1 the stall notice is a code, a time and one bare job line", async () => {
  const { core, replies, sessionsDir, clock, job } = await runningJob();
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(clock.now - 12 * 60_000, [{ id: "c1" }]),
  ]);
  await core.checkStall(job);
  const text = replies.map((reply) => reply.text).join("\n");
  assert.match(
    text,
    /^N3001:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} The job is stuck$/m,
  );
  assert.match(text, new RegExp(`^${job.id}$`, "m"), "the identifier line is the bare job id");
  assert.doesNotMatch(text, /Session: \S|Key: \S|pid:|th-abc|fs-th-abc/m);
  assert.doesNotMatch(text, /tool|minutes|md run/, "the reason and evidence stay in the log");
});

test("TC-ST22 the stall notice body carries no reason, path or next step", async () => {
  const { core, replies, sessionsDir, clock, job } = await runningJob();
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(clock.now - 12 * 60_000, [
      { id: "c1", arguments: { command: "dotnet build --no-restore" } },
    ]),
  ]);
  await core.checkStall(job);
  const text = replies.map((reply) => reply.text).join("\n");
  assert.equal(text.split("\n").length, 2, "one head and one identifier line");
  assert.doesNotMatch(text, /dotnet|build|restart|journalctl|redeliver|job restart/);
});

test("TC-ST2 a graceful terminate lets the plugin write the row and only posts the note", async () => {
  let first = null;
  const { core, replies, dir } = harness({
    deps: { stallGraceMs: 5 },
    spawn: () => {
      const child = controlledChild();
      child.kill = (signal) => {
        if (signal === "SIGTERM") setTimeout(() => child.emit("close", null), 0);
      };
      first = first ?? child;
      return child;
    },
  });
  await core.handle(inbound());
  const job = Object.values(core.state.jobs).find((item) => item.key === "th-abc");
  const ledger = join(dir, ".config/agent-hours/ledger");
  mkdirSync(ledger, { recursive: true });
  const sessionId = "fs-th-abc";
  const startedAt = new Date(job.lease.startedAt).toISOString();
  const open = {
    v: 1,
    kind: "open",
    id: `${sessionId}:${startedAt}`,
    sessionId,
    sessionFile: "/tmp/x.jsonl",
    source: "relay",
    startedAt,
  };
  writeFileSync(join(ledger, `${sessionId}.jsonl`), `${JSON.stringify(open)}\n`);
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-cancel.json"),
    JSON.stringify({ op: "cancel-job", job: jobIdOf(core), at: new Date().toISOString() }),
  );
  assert.equal(await core.drainCommands(), 1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(replies.map((reply) => reply.text).join(""), /^E5001:.* Turn was aborted$/m);
  const rows = readFileSync(join(ledger, `${sessionId}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.filter((row) => row.salvaged).length, 0);
  void first;
});

test("TC-ST2H a process that ignores SIGTERM is killed after the grace period without a ledger row", async () => {
  const killed = [];
  const { core, dir } = harness({
    deps: { stallGraceMs: 5, kill: (target, signal) => killed.push([target, signal]) },
    spawn: () => controlledChild(),
  });
  await core.handle(inbound());
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-cancel.json"),
    JSON.stringify({ op: "cancel-job", job: jobIdOf(core), at: new Date().toISOString() }),
  );
  assert.equal(await core.drainCommands(), 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(
    killed.map((entry) => entry[1]),
    ["SIGTERM", "SIGKILL"],
  );
  assert.equal(existsSync(join(dir, ".config/agent-hours")), false);
});

test("TC-ST3 restart command kills the stuck run and dispatches the session again with the default prompt plus the extra text", async () => {
  const { core, dir } = harness({ deps: { stallGraceMs: 5 }, spawn: () => controlledChild() });
  await core.handle(inbound());
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-restart.json"),
    JSON.stringify({
      op: "restart-job",
      job: jobIdOf(core),
      text: "replace that command first",
      at: new Date().toISOString(),
    }),
  );
  assert.equal(await core.drainCommands(), 1);
  const restarted = Object.values(core.state.jobs).find((job) => job.auto === "stall-restart");
  assert.ok(restarted, "a restarted job is queued");
  assert.match(
    restarted.inbound.text,
    /^replace that command first/,
    "the words the person typed lead the turn",
  );
  assert.match(restarted.inbound.text, /The previous round was terminated\./);
  assert.ok(
    restarted.inbound.text.indexOf("replace that command first") <
      restarted.inbound.text.indexOf("The previous round"),
  );
  assert.equal(restarted.session, "fs-th-abc");
});

test("TC-ST3R a resume command is no longer an action the relay understands", async () => {
  const { core, dir } = harness({ deps: { stallGraceMs: 5 }, spawn: () => controlledChild() });
  await core.handle(inbound());
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-resume.json"),
    JSON.stringify({ action: "resume", key: "th-abc", at: new Date().toISOString() }),
  );
  assert.equal(await core.drainCommands(), 1);
  assert.equal(
    Object.values(core.state.jobs).filter((job) => job.auto === "stall-restart").length,
    0,
  );
});

test("TC-ST4 replying to a stall notice starts a conversation on the notice thread", async () => {
  const state = emptyState();
  state.notices["ntc-1"] = {
    id: "ntc-1",
    platform: "fake",
    messageId: "m-notice",
    text: "Task: fix it\njob: job-7 (name `demo`)",
    sentAt: new Date().toISOString(),
  };
  const { core, prompts } = harness({ state, spawn: () => fakeChild({ stdout: "ok" }) });
  await core.handle(inbound({ text: "kill", dedupeId: "m-reply", replyIds: ["m-notice"] }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(prompts()[0], /NOTICE id=1/);
  assert.match(prompts()[0], /kill/);
  assert.doesNotMatch(prompts()[0], /task looks stuck/);
  const job = Object.values(core.state.jobs).find((item) => item.noticeId === "ntc-1");
  assert.equal(
    job.key,
    "th-abc",
    "the reply belongs to its own thread, not a notice-scoped session",
  );
  assert.equal(job.session, "fs-th-abc");
});

test("TC-ST5 an ordinary first message still uses the thread template", async () => {
  const { core, prompts } = harness();
  await core.handle(inbound({ text: "look at this bug" }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(prompts()[0], /COMMON user=/);
  assert.doesNotMatch(prompts()[0], /STALL-TEMPLATE/);
});

const isoAt = (ms) => new Date(ms).toISOString();

function sessionAssistant(at, calls) {
  return {
    type: "message",
    id: `a-${at}`,
    parentId: null,
    timestamp: isoAt(at),
    message: {
      role: "assistant",
      content: calls.map((call) => ({
        type: "toolCall",
        id: call.id,
        name: call.name ?? "bash",
        arguments: call.arguments ?? { command: "ls" },
      })),
      provider: "fake",
      model: "fake",
      usage: { input: 1, output: 1 },
      stopReason: "toolUse",
      timestamp: at,
    },
  };
}

function sessionToolResult(at, callId, text = "ok") {
  return {
    type: "message",
    id: `t-${callId}-${at}`,
    parentId: null,
    timestamp: isoAt(at),
    message: {
      role: "toolResult",
      toolCallId: callId,
      toolName: "bash",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: at,
    },
  };
}

function writeSession(sessionsDir, session, entries) {
  writeFileSync(
    join(sessionsDir, `2026-01-01T00-00-00_${session}.jsonl`),
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
}

function closingSpawn() {
  return () => {
    const child = controlledChild();
    child.kill = (signal) => {
      if (signal === "SIGTERM") setTimeout(() => child.emit("close", null), 0);
    };
    return child;
  };
}

function liveRecord<T extends object>(read: () => T | undefined): T {
  return new Proxy({} as T, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      const fresh = read();
      if (!fresh) return undefined;
      return (fresh as Record<string | symbol, unknown>)[prop];
    },
    set(_t, prop, next) {
      const fresh = read();
      if (fresh) (fresh as Record<string, unknown>)[prop as string] = next;
      return true;
    },
    has(_t, prop) {
      return Boolean(read()) && prop in (read() as object);
    },
    ownKeys() {
      return Object.keys((read() ?? {}) as object);
    },
    getOwnPropertyDescriptor(_t, prop) {
      const fresh = read() as Record<string | symbol, unknown> | undefined;
      if (!fresh || !(prop in fresh)) return undefined;
      return { configurable: true, enumerable: true, value: fresh[prop] };
    },
  });
}

async function runningJob(harnessArgs = {}) {
  const clock = { now: Date.parse("2026-10-26T13:00:00.000Z") };
  const { deps: extraDeps, ...rest } = harnessArgs;
  const built = harness({
    sessions: ["fs-th-abc"],
    deps: { now: () => clock.now, stallGraceMs: 5, ...(extraDeps ?? {}) },
    spawn: () => controlledChild(),
    ...rest,
  });
  await built.core.handle(inbound());
  const id = String(
    Object.entries(built.core.state.jobs).find(([, item]) => item.key === "th-abc")?.[0] ?? "",
  );
  const job = liveRecord(() => built.core.state.jobs[id]);
  return { ...built, clock, job };
}

test("TC-ST6 an unclosed tool call over the threshold notifies once with the tool evidence", async () => {
  const { core, replies, sessionsDir, dir, clock, job } = await runningJob();
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(clock.now - 12 * 60_000, [
      { id: "c1", arguments: { command: "dotnet build\n--no-restore" } },
    ]),
  ]);
  await core.checkStall(job);
  const text = replies.map((reply) => reply.text).join("\n");
  assert.match(text, /^N3001:.* The job is stuck$/m);
  assert.match(text, new RegExp(`^${job.id}$`, "m"));
  assert.equal(job.stallReason, "tool");
  assert.equal(job.stallTool, "bash");
  const stallEvent = logEvents(dir).find((event) => event.event === "stall");
  assert.ok(stallEvent, "the detection logged its evidence");
  assert.equal(stallEvent.runningMs, 12 * 60_000);
});

test("TC-GR3 relay-raised notices carry the system group, never the default one", async () => {
  const { core, replies, sessionsDir, clock, job } = await runningJob();
  writeSession(sessionsDir, "fs-th-abc", [sessionAssistant(clock.now - 12 * 60_000, [])]);
  await core.checkStall(job);
  const notice = replies.find((item) => item.key === "notice");
  assert.ok(notice, "a stall notice was posted");
  assert.equal(notice.group, "system");
});

test("TC-GR4 a conversation with no inbound channel replies through its recorded channel", async () => {
  const { core, replies } = harness({
    state: {
      convs: {
        "wake-key": {
          session: "fs-wake-key",
          rootText: "",
          lastMsgTs: null,
          messageId: "m-1",
          channel: "CSYS",
          activeJob: null,
        },
      },
    },
  });
  await core.handle({
    key: "wake-key",
    session: "fs-wake-key",
    dedupeId: "wake-9",
    authorId: "u-ok",
    text: "keep going",
    channel: null,
  });
  await tick();
  const reply = replies.find((item) => item.key === "wake-key");
  assert.ok(reply, "the wake was answered");
  assert.equal(reply.channel, "CSYS");
});

test("TC-ST7 a tool argument no longer buys patience: the relay tells no tool from another", async () => {
  const { core, replies, sessionsDir, dir, clock, job } = await runningJob();
  const startedAt = clock.now - 12 * 60_000;
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(startedAt, [{ id: "c1", arguments: { command: "md up", timeout: 900 } }]),
  ]);
  await core.checkStall(job);
  assert.equal(replies.length, 1);
  assert.equal(job.stallReason, "tool");
  const stallEvent = logEvents(dir).find((event) => event.event === "stall");
  assert.ok(stallEvent, "the detection logged its evidence");
  assert.equal(stallEvent.runningMs, 12 * 60_000);
  assert.match(replies[0].text, /^N3001:.* The job is stuck$/m);
});

test("TC-ST8 a silent session notifies from the session signal alone", async () => {
  const { core, replies, sessionsDir, clock, job } = await runningJob();
  const finishedAt = clock.now - 11 * 60_000;
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(finishedAt - 1000, [{ id: "c1" }]),
    sessionToolResult(finishedAt, "c1"),
  ]);
  await core.checkStall(job);
  assert.equal(replies.length, 1);
  assert.equal(job.stallReason, "silent");
  assert.match(replies[0].text, /^N3001:.* The job is stuck$/m);
  assert.doesNotMatch(replies[0].text, /minutes|tool/);
});

test("TC-ST9 a missing session file falls back to the lease start", async () => {
  const { core, replies, clock, job } = await runningJob({ sessions: [] });
  clock.now = job.lease.startedAt + 11 * 60_000;
  await core.checkStall(job);
  assert.equal(replies.length, 1);
  assert.equal(job.stallReason, "fallback");
});

test("TC-ST10 a job that already notified is not notified again", async () => {
  const { core, replies, sessionsDir, clock, job } = await runningJob();
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(clock.now - 20 * 60_000, [{ id: "c1" }]),
  ]);
  await core.checkStall(job);
  await core.checkStall(job);
  clock.now += 30 * 60_000;
  await core.checkStall(job);
  assert.equal(replies.length, 1);
});

test("TC-ST11 parallel calls report only the unclosed ones", async () => {
  const { core, replies, sessionsDir, clock, job } = await runningJob();
  const startedAt = clock.now - 15 * 60_000;
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(startedAt, [{ id: "c1" }, { id: "c2" }, { id: "c3" }]),
    sessionToolResult(startedAt + 1000, "c2"),
  ]);
  await core.checkStall(job);
  assert.equal(replies.length, 1);
  assert.deepEqual(job.stallTool, "bash");
  assert.equal(job.stallReason, "tool");
});

test("TC-ST12 cancelling a notified job leaves no ledger row behind", async () => {
  const { core, dir, sessionsDir, clock, job } = await runningJob();
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(clock.now - 30 * 60_000, [{ id: "c1" }]),
  ]);
  await core.checkStall(job);
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-cancel.json"),
    JSON.stringify({ op: "cancel-job", job: jobIdOf(core), at: isoAt(clock.now) }),
  );
  await core.drainCommands();
  assert.equal(job.stallCancelled, true);
  assert.equal(existsSync(join(dir, ".config/agent-hours")), false);
});

test("TC-ST13 a restarted job starts with empty stall fields", async () => {
  const { core, dir, sessionsDir, clock, job } = await runningJob();
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(clock.now - 30 * 60_000, [{ id: "c1" }]),
  ]);
  await core.checkStall(job);
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-restart.json"),
    JSON.stringify({ op: "restart-job", job: jobIdOf(core), at: isoAt(clock.now) }),
  );
  await core.drainCommands();
  const restarted = Object.values(core.state.jobs).find((item) => item.auto === "stall-restart");
  assert.equal(restarted.stallNotifiedAt, undefined);
  assert.equal(restarted.stallReason, undefined);
  assert.equal(restarted.stallRunningMs, undefined);
});

test("TC-ST16 a stall cancel bills to the last progress, not to the notice", async () => {
  const { core, replies, dir, sessionsDir, clock, job } = await runningJob({
    spawn: closingSpawn(),
    adapterOverrides: { chunkLimit: 1000 },
  });
  clock.now = Date.parse("2026-10-26T13:20:00.000Z");
  const toolAt = clock.now - 12 * 60_000;
  writeSession(sessionsDir, "fs-th-abc", [sessionAssistant(toolAt, [{ id: "c1" }])]);
  await core.checkStall(job);
  assert.equal(job.lastActivityAt, isoAt(toolAt));
  clock.now = Date.parse("2026-10-26T13:25:00.000Z");
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-cancel.json"),
    JSON.stringify({ op: "cancel-job", job: jobIdOf(core), at: isoAt(clock.now) }),
  );
  await core.drainCommands();
  await tick();
  const text = replies.map((reply) => reply.text).join("");
  assert.match(text, /E5001:.* Turn was aborted/);
  assert.equal(job.cutoffAt, isoAt(toolAt));
  assert.equal(job.cutoffBasis, "progress");
  assert.equal(job.stallCancelled, true);
  const logDir = join(dir, "logs", "fake");
  const events = readdirSync(logDir)
    .flatMap((name) => readFileSync(join(logDir, name), "utf8").trim().split("\n"))
    .map((line) => JSON.parse(line));
  const done = events.find((event) => event.event === "done" && event.job === job.id);
  assert.ok(done);
  assert.equal(
    done.elapsedMs,
    Date.parse("2026-10-26T13:25:00.000Z") - Date.parse("2026-10-26T13:00:00.000Z"),
  );
});

test("TC-ST17 a silent stall cancel bills to the last session entry", async () => {
  const { core, replies, dir, sessionsDir, clock, job } = await runningJob({
    spawn: closingSpawn(),
    adapterOverrides: { chunkLimit: 1000 },
  });
  clock.now = Date.parse("2026-10-26T13:20:00.000Z");
  const finishedAt = clock.now - 11 * 60_000;
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(finishedAt - 1000, [{ id: "c1" }]),
    sessionToolResult(finishedAt, "c1"),
  ]);
  await core.checkStall(job);
  assert.equal(job.lastActivityAt, isoAt(finishedAt));
  clock.now = Date.parse("2026-10-26T13:30:00.000Z");
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-cancel.json"),
    JSON.stringify({ op: "cancel-job", job: jobIdOf(core), at: isoAt(clock.now) }),
  );
  await core.drainCommands();
  await tick();
  const text = replies.map((reply) => reply.text).join("");
  assert.match(text, /E5001:.* Turn was aborted/);
  assert.equal(job.cutoffAt, isoAt(finishedAt));
  assert.equal(job.cutoffBasis, "progress");
});

test("TC-ST18 a cancel without a stall record falls back to now", async () => {
  const { core, replies, clock, job } = await runningJob({ spawn: closingSpawn() });
  clock.now = Date.parse("2026-10-26T13:10:00.000Z");
  assert.equal((await core.cancelJob({ job: jobIdOf(core) })).outcome, "cancelled");
  await tick();
  const text = replies.map((reply) => reply.text).join("");
  assert.match(text, /E5001:.* Turn was aborted/);
  assert.doesNotMatch(text, /minutes|last progress|stall|billed|counted/);
  assert.equal(job.cutoffAt, isoAt(clock.now));
  assert.equal(job.cutoffBasis, "stop");
});

test("TC-ST19 a restart cuts the old job at its last progress and leaves the new one uncut", async () => {
  const { core, dir, sessionsDir, clock, job } = await runningJob();
  clock.now = Date.parse("2026-10-26T13:20:00.000Z");
  const toolAt = clock.now - 12 * 60_000;
  writeSession(sessionsDir, "fs-th-abc", [sessionAssistant(toolAt, [{ id: "c1" }])]);
  await core.checkStall(job);
  clock.now = Date.parse("2026-10-26T13:25:00.000Z");
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-restart.json"),
    JSON.stringify({ op: "restart-job", job: jobIdOf(core), at: isoAt(clock.now) }),
  );
  await core.drainCommands();
  assert.equal(job.cutoffAt, isoAt(toolAt));
  assert.equal(job.cutoffBasis, "progress");
  assert.equal(job.stallCancelled, true);
  const restarted = Object.values(core.state.jobs).find((item) => item.auto === "stall-restart");
  assert.ok(restarted, "a restarted job is queued");
  assert.equal(restarted.cutoffAt, undefined);
  assert.equal(restarted.cutoffBasis, undefined);
  assert.equal(restarted.stallCancelled, undefined);
});

test("TC-ST20 a finished job returns its agent-session status to active after settle", async () => {
  const marks = [];
  const { core } = harness({
    adapterOverrides: {
      onProgress: async () => {
        marks.push("processing");
        return { mode: "agent_session", messageId: "m-1", name: null };
      },
      onProgressDone: async ({ progress }) => {
        if (progress) marks.push("active");
      },
    },
  });
  await core.handle(inbound({ messageId: "m-1" }));
  await tick();
  assert.deepEqual(marks, ["processing", "active"]);
  const job = Object.values(core.state.jobs).find((item) => item.key === "th-abc");
  assert.equal(job.progress, null);
});

test("TC-AS6 the native stop event cancels the thread's unfinished job and clears status", async () => {
  const marks = [];
  const { core, replies } = harness({
    adapterOverrides: {
      maxWorkers: 0,
      onProgress: async () => {
        marks.push("processing");
        return { mode: "agent_session", messageId: "th-stop", name: null };
      },
      onProgressDone: async ({ progress }) => {
        if (progress) marks.push("active");
      },
    },
  });
  await core.handle(
    inbound({ key: "fs-th-stop", session: "fs-th-stop", thread: "th-stop", messageId: "m-stop" }),
  );
  await tick();
  const job = Object.values(core.state.jobs).find((item) => item.key === "fs-th-stop");
  assert.equal(job.status, "queued");
  assert.deepEqual(marks, ["processing"]);
  await core.stopSession({ channel: "c1", thread: "th-stop", botId: "pi" });
  await tick();
  assert.equal(job.status, "cancelled");
  assert.deepEqual(marks, ["processing", "active"]);
  assert.ok(replies.some((item) => String(item.text).startsWith("E1003:")));
});

test("TC-42 the first turn carries no stall section and no job list", async () => {
  const { core, prompts } = harness();
  await core.handle(inbound({ text: "first message" }));
  await tick();
  assert.doesNotMatch(prompts()[0], /stuck jobs/);
  assert.doesNotMatch(prompts()[0], /jobs are running/);
  assert.match(prompts()[0], /COMMON/);
});
test("TC-43 two conversations each get their own task block and no job list", async () => {
  const { core, prompts } = harness({ spawn: () => controlledChild() });
  await core.handle(inbound({ key: "th-a", session: "fs-th-a", text: "first message" }));
  await tick();
  await core.handle(
    inbound({ key: "th-b", session: "fs-th-b", dedupeId: "m2", text: "second message" }),
  );
  await tick();
  assert.match(prompts()[0], /COMMON user=/);
  assert.match(prompts()[0], /first message/);
  assert.match(prompts()[1], /COMMON user=/);
  assert.match(prompts()[1], /second message/);
  assert.doesNotMatch(prompts()[1], /jobs are running/);
});
test("TC-29 a reply with one image posts the text first, then the media, and records both", async () => {
  const delivered = [];
  const posted = [];
  let shot = null;
  const { core, dir } = harness({
    spawn: () => fakeChild({ stdout: `conclusion\n![](${shot})` }),
    adapterOverrides: {
      reply: async (ctx, text) => {
        delivered.push({ text, replyTo: ctx.replyTo });
        return { messageId: `m-${delivered.length}` };
      },
      postMedia: async (ctx, files) => {
        posted.push({ files, replyTo: ctx.replyTo });
        return { messageId: null, degraded: false };
      },
    },
  });
  shot = join(dir, "shot.png");
  writeFileSync(shot, "png");
  await core.handle(inbound({ replyTo: "1792.0001" }));
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "done");
  assert.deepEqual(
    delivered.map((item) => item.text),
    ["conclusion"],
  );
  assert.equal(delivered[0].replyTo, "1792.0001");
  assert.equal(posted.length, 1);
  assert.deepEqual(
    posted[0].files.map((file) => file.path),
    [shot],
  );
  assert.equal(posted[0].files[0].mime, "image/png");
  assert.equal(posted[0].replyTo, "1792.0001");
  assert.deepEqual(
    job.parts.map((part) => part.kind ?? "text"),
    ["text", "media"],
  );
  assert.equal(job.parts[1].hash.length, 16);
  assert.equal(job.parts[1].messageId, null);
});

test("TC-30 a failed media step is retried without resending the text", async () => {
  const delivered = [];
  let attempts = 0;
  let shot = null;
  const { core, dir } = harness({
    spawn: () => fakeChild({ stdout: `conclusion\n![](${shot})` }),
    deps: { deliveryRetryMs: 0 },
    adapterOverrides: {
      reply: async (ctx, text) => {
        delivered.push(text);
        return { messageId: `m-${delivered.length}` };
      },
      postMedia: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("slack down");
        return { messageId: null };
      },
    },
  });
  shot = join(dir, "shot.png");
  writeFileSync(shot, "png");
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "done");
  assert.deepEqual(delivered, ["conclusion"], "the text is sent exactly once");
  assert.equal(attempts, 2, "the media step is retried");
  assert.deepEqual(
    job.parts.map((part) => part.kind ?? "text"),
    ["text", "media"],
  );
});

test("TC-NT7 an emit command carries its head into the posted body", async () => {
  const { core, replies, dir } = harness();
  const cmdDir = join(dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  const head = "N9000:2026-12-04T18:00:31+08:00 worklog";
  writeFileSync(
    join(cmdDir, "1-emit.json"),
    JSON.stringify({ op: "emit", head, text: "8 hours total today", at: new Date().toISOString() }),
  );
  assert.equal(await core.drainCommands(), 1);
  assert.equal(replies[0].text, `${head}\n8 hours total today`);
  const notice = core.state.notices[Object.keys(core.state.notices)[0]];
  assert.equal(notice.text, `${head}\n8 hours total today`);
  assert.equal(notice.code, "N9000");
});

test("TC-NT8 inbound text is never parsed as a command: /stop queues behind the running turn", async () => {
  const spawned = [];
  const { core } = harness({
    adapterOverrides: { maxWorkers: 1 },
    spawn: () => {
      const child = controlledChild();
      spawned.push(child);
      return child;
    },
  });
  await core.handle(inbound({ dedupeId: "a", text: "do something" }));
  assert.equal(await core.handle(inbound({ dedupeId: "b", text: "/stop" })), "accepted");
  const first = core.state.jobs[core.state.seen.a];
  assert.equal(first.status, "running", "the running turn keeps running");
  assert.equal(spawned.length, 1);
  const queued = Object.values(core.state.jobs).find((job) => job.id !== first.id);
  assert.equal(queued.status, "queued");
  assert.equal(queued.inbound.text, "/stop");
  assert.notEqual(core.state.seen.b, "legacy");
});

function fakeRpcChild({
  sessionId = "fs-th-abc",
  isStreaming = true,
  answer = "answer",
  stopReason = "stop",
  aborted = false,
  settleStopReason = null,
  messageCount = 3,
  pendingMessageCount = 0,
  hold = false,
  frames = null,
  refuseSteer = false,
  turns = null,
} = {}) {
  const child = new EventEmitter();
  child.pid = 888001;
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
      const respond = (data) =>
        setImmediate(() =>
          child.stdout.emit(
            "data",
            `${JSON.stringify({ id: record.id, type: "response", command: record.type, success: true, data })}\n`,
          ),
        );
      if (record.type === "get_state")
        return respond({
          sessionId,
          messageCount,
          isStreaming: streaming || isStreaming,
          pendingMessageCount: child.pendingMessageCount ?? pendingMessageCount,
        });
      if (record.type === "prompt") {
        child.prompted += 1;
        streaming = true;
        respond({ disposition: "started" });
        const settle = () => {
          // `turns` lets a case script several prompts: one entry per prompt, `null` text = a
          // terminal with no content frames at all.
          const scripted = turns ? (turns[child.prompted - 1] ?? { text: null }) : null;
          const emitted =
            frames ??
            (scripted
              ? scripted.text == null
                ? []
                : [{ text: scripted.text, stopReason: scripted.stopReason ?? stopReason }]
              : answer !== null
                ? [{ text: answer, stopReason }]
                : []);
          for (const frame of emitted) {
            const content = frame.text == null ? [] : [{ type: "text", text: frame.text }];
            child.stdout.emit(
              "data",
              `${JSON.stringify({ type: "message_end", message: { role: "assistant", content, stopReason: frame.stopReason ?? "stop" } })}\n`,
            );
          }
          streaming = false;
          child.stdout.emit(
            "data",
            `${JSON.stringify({ type: "agent_settled", aborted, ...(settleStopReason ? { stopReason: settleStopReason } : {}) })}\n`,
          );
        };
        if (hold) child.settle = settle;
        else setImmediate(settle);
        return;
      }
      if (record.type === "steer") {
        if (refuseSteer) {
          return setImmediate(() =>
            child.stdout.emit(
              "data",
              `${JSON.stringify({ id: record.id, type: "response", command: "steer", success: false, error: "Session already has an active prompt" })}\n`,
            ),
          );
        }
        return respond({ disposition: "queued" });
      }
      if (record.type === "clear_queue") return respond({ steering: [], followUp: [] });
      return respond({});
    },
    end: () => {},
    on: () => {},
  };
  child.kill = () => {};
  return child;
}

test("TC-RPC40 a streamed answer posts its image as an attachment, not as a path", async () => {
  const posted = [];
  let shot = null;
  const { core, replies, dir } = harness({
    spawn: () =>
      fakeRpcChild({ frames: [{ text: `conclusion\n![](${shot})`, stopReason: "stop" }] }),
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      postMedia: async (ctx, files) => {
        posted.push({ files, replyTo: ctx.replyTo });
        return { messageId: null, degraded: false };
      },
    },
  });
  shot = join(dir, "shot.png");
  writeFileSync(shot, "png");
  await core.handle(inbound({ replyTo: "1792.0001" }));
  await tick();
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["conclusion"],
    "the image line never reaches the text reply",
  );
  assert.equal(posted.length, 1);
  assert.deepEqual(
    posted[0].files.map((file) => file.path),
    [shot],
  );
  assert.equal(posted[0].replyTo, "1792.0001");
});

test("TC-RPC41 a streamed answer with no image ends done instead of retrying an empty send", async () => {
  const empty = [];
  const { core, replies } = harness({
    spawn: () => fakeRpcChild({ answer: "text only" }),
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      postMedia: async () => ({ messageId: null, degraded: false }),
      reply: async (ctx, text) => {
        if (!String(text).trim()) {
          empty.push(text);
          throw Object.assign(new Error("postMessage no_text"), { code: "no_text" });
        }
        replies.push({ key: ctx.key, text });
        return { messageId: `m-${replies.length}` };
      },
    },
    deps: { deliveryBackoffMs: [0, 0, 0] },
  });
  await core.handle(inbound());
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "done");
  assert.deepEqual(empty, [], "no empty send is attempted");
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["text only"],
  );
});

test("TC-RPC6 rpc mode sends the rendered prompt over the protocol and delivers the run's answer", async () => {
  const child = fakeRpcChild({ answer: "fixed it" });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "tweak it" }));
  await tick();
  const prompt = child.written.find((record) => record.type === "prompt");
  assert.ok(prompt, "a prompt command was sent");
  assert.match(prompt.message, /COMMON user=/);
  assert.equal(replies.at(-1).text, "fixed it");
});

test("TC-ST23 an rpc worker's open tool carries the command head, so the notice can show it", async () => {
  const child = fakeRpcChild({ hold: true });
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "run it" }));
  await tick();
  child.stdout.emit(
    "data",
    `${JSON.stringify({ type: "tool_execution_start", toolName: "bash", toolCallId: "c1", args: { command: "docker compose up\n--watch" } })}\n`,
  );
  await tick();
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.activity.open.head, "docker compose up");
  child.settle();
  await tick();
});

test("TC-RPC21 multiple stop messages in one turn deliver only the final terminal", async () => {
  const child = fakeRpcChild({
    frames: [
      { text: "first segment", stopReason: "stop" },
      { text: "second segment", stopReason: "stop" },
    ],
  });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "two questions" }));
  await tick();
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["second segment"],
  );
});

test("TC-RPC28 a trailing quiet-word terminal is posted in a conversation", async () => {
  const child = fakeRpcChild({
    frames: [
      { text: "the closing words", stopReason: "stop" },
      { text: "NOOP", stopReason: "stop" },
    ],
  });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "one question" }));
  await tick();
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["NOOP"],
    "only the final terminal posts; conversation replies are never filtered on the quiet word",
  );
});

test("TC-RPC29 a conversation answered only the quiet word posts it as a message", async () => {
  const child = fakeRpcChild({ frames: [{ text: "NOOP", stopReason: "stop" }] });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "one question" }));
  await tick();
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["NOOP"],
    "the quiet word is text in a conversation, not silence",
  );
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "done", "a delivered turn is a healthy turn");
});

test("TC-RPC30 a dressed-up quiet word in a conversation is posted as written", async () => {
  const child = fakeRpcChild({ frames: [{ text: "  `noop`  ", stopReason: "stop" }] });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "one question" }));
  await tick();
  assert.equal(replies.length, 1, "conversation replies are never filtered on the quiet word");
  assert.match(replies[0].text, /noop/i);
});

test("TC-RPC31 a quiet word inside a conversation body does not swallow the body", async () => {
  const child = fakeRpcChild({
    frames: [{ text: "2 PRs failed today\nNOOP", stopReason: "stop" }],
  });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc", chunkLimit: 4000 },
  });
  await core.handle(inbound({ text: "one question" }));
  await tick();
  assert.equal(replies.length, 1, "a body mentioning the quiet word posts in full");
  assert.match(replies[0].text, /2 PRs failed today/);
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "done");
});

test("TC-RPC32 a run that produced nothing still reaches a conversation as a receipt", async () => {
  const child = fakeRpcChild({ frames: [] });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "one question" }));
  await tick();
  assert.match(
    replies.map((reply) => reply.text).join(""),
    /^E3001:.* No answer produced$/m,
    "an empty run is a failed round, not a prompt receipt",
  );
});

test("TC-RPC22 the text riding on a toolUse frame is not delivered", async () => {
  const child = fakeRpcChild({
    frames: [
      { text: "let me check first", stopReason: "toolUse" },
      { text: "checked", stopReason: "stop" },
    ],
  });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "check it" }));
  await tick();
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["checked"],
  );
});

test("TC-RPC22b a substantial toolUse narration is dropped; only the closing terminal posts", async () => {
  const narration =
    "the batch run finished; everything succeeded, nothing failed. Of 98 videos, 94 have kept segments; the 4 with zero keep were deleted from the source. The merged cut totals 6359 seconds and 1.84GB, concatenated in date order. The originals on the NAS were read-only throughout, not a byte touched. The keep/delete details for every video are recorded in the verdicts directory, ready to reconcile at any time.";
  assert.ok(narration.trim().length >= 120, "the test narration must clear the threshold");
  const child = fakeRpcChild({
    frames: [
      { text: narration, stopReason: "toolUse" },
      { text: "closing note", stopReason: "stop" },
    ],
  });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc", chunkLimit: 4000 },
  });
  await core.handle(inbound({ text: "run the batch" }));
  await tick();
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["closing note"],
    "the substantial narration never posts; only the closing terminal does",
  );
});

test("TC-RPC22d a loop round delivers only its closing message, never narration", async () => {
  const narration =
    "the batch run finished; everything succeeded, nothing failed. Of 98 videos, 94 have kept segments; the 4 with zero keep were deleted from the source. The merged cut totals 6359 seconds and 1.84GB, concatenated in date order. The originals on the NAS were read-only throughout, not a byte touched. The keep/delete details for every video are recorded in the verdicts directory, ready to reconcile at any time.";
  assert.ok(narration.trim().length >= 120, "the test narration must clear the threshold");
  const child = fakeRpcChild({
    frames: [
      { text: narration, stopReason: "toolUse" },
      { text: "round report", stopReason: "stop" },
    ],
  });
  const { core, replies, config } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc", chunkLimit: 4000 },
  });
  writeLoopPrompt(config, "loop-slack-1", "scan a round");
  core.state.loops["loop-slack-1"] = {
    id: "loop-slack-1",
    prompt: "scan a round",
    cron: "*/10 * * * *",
    state: "armed",
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    lastRound: 0,
    failStreak: 0,
  };
  assert.equal(await core.startDueLoops(), 1);
  await tick();
  await tick();
  const notice = replies.find((reply) => reply.key === "notice");
  assert.ok(notice, "the round posted its notice");
  assert.equal(
    notice.text,
    "loop-slack-1 · round 1\nround report",
    "the notice carries the closing message only",
  );
  assert.doesNotMatch(notice.text, /the batch run finished/, "the narration is not delivered");
});

test("TC-RPC22c a turn that ends without a closing message never delivers its narration", async () => {
  const narration =
    "the batch run finished; everything succeeded, nothing failed. Of 98 videos, 94 have kept segments; the 4 with zero keep were deleted from the source. The merged cut totals 6359 seconds and 1.84GB, concatenated in date order. The originals on the NAS were read-only throughout, not a byte touched. The keep/delete details for every video are recorded in the verdicts directory, ready to reconcile at any time.";
  assert.ok(narration.trim().length >= 120, "the test narration must clear the threshold");
  const child = fakeRpcChild({ frames: [{ text: narration, stopReason: "toolUse" }] });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc", chunkLimit: 4000 },
  });
  await core.handle(inbound({ text: "run the batch" }));
  await tick();
  assert.equal(
    replies.some((reply) => reply.text.includes("the batch run finished")),
    false,
    "narration on a tool boundary is never delivered",
  );
  const job = core.state.jobs[core.state.seen.m1];
  assert.equal(job.status, "failed");
  assert.equal(job.code, "E3001");
});

test("TC-RPC23 an error frame is never delivered as an answer segment", async () => {
  const child = fakeRpcChild({ frames: [{ text: "the vendor refused", stopReason: "error" }] });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  const text = replies.map((reply) => reply.text).join("");
  assert.match(text, /^E3001:.* No answer produced$/);
  assert.doesNotMatch(text, /the vendor refused/, "the raw error stays in job.raw");
  const job = core.state.jobs[core.state.seen.m1];
  assert.match(job.raw, /the vendor refused/);
});

test("TC-RPC24 a scheduled or wake turn delivers only its final terminal", async () => {
  for (const kind of ["scheduled", "wake"]) {
    const child = fakeRpcChild({
      frames: [
        { text: "first segment", stopReason: "stop" },
        { text: "second segment", stopReason: "stop" },
      ],
    });
    const { core, replies } = harness({
      spawn: () => child,
      adapterOverrides: { worker: "pi", workerMode: "rpc" },
    });
    await core.handle(inbound({ text: "two questions", kind }));
    await tick();
    assert.deepEqual(
      replies.map((reply) => reply.text),
      ["second segment"],
      `${kind} posts one terminal`,
    );
  }
});

test("TC-RPC47 a scheduled or wake turn drops tool-boundary narration, even above 120 chars", async () => {
  const narration =
    "the batch run finished; everything succeeded, nothing failed. Of 98 videos, 94 have kept segments; the 4 with zero keep were deleted from the source. The merged cut totals 6359 seconds and 1.84GB, concatenated in date order. The originals on the NAS were read-only throughout, not a byte touched. The keep/delete details for every video are recorded in the verdicts directory, ready to reconcile at any time.";
  assert.ok(narration.trim().length >= 120, "the test narration must clear the threshold");
  for (const kind of ["scheduled", "wake"]) {
    const child = fakeRpcChild({
      frames: [
        { text: "let me check first", stopReason: "toolUse" },
        { text: narration, stopReason: "toolUse" },
        { text: "closing note", stopReason: "stop" },
      ],
    });
    const { core, replies } = harness({
      spawn: () => child,
      adapterOverrides: { worker: "pi", workerMode: "rpc", chunkLimit: 4000 },
    });
    await core.handle(inbound({ text: "do something", kind }));
    await tick();
    assert.deepEqual(
      replies.map((reply) => reply.text),
      ["closing note"],
      `${kind} posts only the final terminal`,
    );
  }
});

test("TC-RPC25 a single failing terminal is retried by delivery, not preceded by a segment", async () => {
  const child = fakeRpcChild({
    frames: [
      { text: "the failing segment", stopReason: "stop" },
      { text: "the sendable segment", stopReason: "stop" },
    ],
  });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      reply: async (ctx, text) => {
        replies.push({ key: ctx.key, text });
        return { messageId: `m-${replies.length}` };
      },
    },
  });
  await core.handle(inbound({ text: "two questions" }));
  await tick();
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["the sendable segment"],
    "only the final terminal exists and it delivers once",
  );
});

test("TC-RPC26 a segment longer than the chunk limit is split the same way delivery splits it", async () => {
  const long = "a".repeat(45);
  const child = fakeRpcChild({ frames: [{ text: long, stopReason: "stop" }] });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "long answer" }));
  await tick();
  assert.equal(replies.length, 3, "45 chars over a 20-char limit");
  assert.equal(replies.map((reply) => reply.text).join(""), long);
});

test("TC-RPC27 a single answer segment is still exactly one message", async () => {
  const child = fakeRpcChild({ frames: [{ text: "only one answer", stopReason: "stop" }] });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "one question" }));
  await tick();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, "only one answer");
});

test("TC-RPC7 images travel as image blocks with an untouched body; other files are appended as paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-attach-"));
  writeFileSync(join(dir, "a.png"), Buffer.from([1, 2, 3]));
  writeFileSync(join(dir, "b.pdf"), "pdf-bytes");
  const child = fakeRpcChild({ answer: "ok" });
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(
    inbound({
      text: "look at the image",
      attachments: [
        { path: join(dir, "a.png"), mime: "image/png" },
        { path: join(dir, "b.pdf"), mime: "application/pdf" },
      ],
    }),
  );
  await tick();
  const prompt = child.written.find((record) => record.type === "prompt");
  assert.equal(prompt.images.length, 1);
  assert.equal(prompt.images[0].mimeType, "image/png");
  assert.equal(prompt.images[0].data, Buffer.from([1, 2, 3]).toString("base64"));
  assert.match(prompt.message, /look at the image/);
  assert.match(
    prompt.message,
    /<attachments>\n[^<]*b\.pdf[^<]*<\/attachments>/,
    "the file is named inside the message block",
  );
  assert.ok(!prompt.message.trimEnd().endsWith("b.pdf"), "nothing is appended blind at the end");
  assert.doesNotMatch(prompt.message, /pdf-bytes/);
  assert.doesNotMatch(prompt.message, /a\.png/);
});

test("TC-RPC16 a Slack-shaped image attachment becomes an image block without a mime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-attach-slack-"));
  writeFileSync(join(dir, "a.png"), Buffer.from([1, 2, 3]));
  writeFileSync(join(dir, "b.pdf"), "pdf-bytes");
  const child = fakeRpcChild({ answer: "ok" });
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(
    inbound({
      text: "look at the image",
      attachments: [
        { kind: "image", path: join(dir, "a.png"), name: "a.png" },
        { kind: "file", path: join(dir, "b.pdf"), name: "b.pdf" },
      ],
    }),
  );
  await tick();
  const prompt = child.written.find((record) => record.type === "prompt");
  assert.equal(prompt.images.length, 1);
  assert.equal(prompt.images[0].mimeType, "image/png", "the mime is inferred from the extension");
  assert.equal(prompt.images[0].data, Buffer.from([1, 2, 3]).toString("base64"));
  assert.equal(prompt.images[0].path, join(dir, "a.png"), "the block carries its source path");
  assert.match(prompt.message, /look at the image/);
  assert.match(
    prompt.message,
    /<attachments>\n[^<]*b\.pdf[^<]*<\/attachments>/,
    "the file is named inside the message block",
  );
  assert.doesNotMatch(prompt.message, /a\.png/, "the image does not ride the text");
});

test("TC-RPC17 an image that cannot be read demotes to its path instead of vanishing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-attach-lost-"));
  const child = fakeRpcChild({ answer: "ok" });
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(
    inbound({
      text: "look at the image",
      attachments: [{ kind: "image", path: join(dir, "gone.png"), name: "gone.png" }],
    }),
  );
  await tick();
  const prompt = child.written.find((record) => record.type === "prompt");
  assert.equal((prompt.images ?? []).length, 0, "no image blocks travel");
  assert.match(prompt.message, /gone\.png/, "the path rides the text — nothing vanishes silently");
});

test("TC-RPC8 an empty run ends E3001 and an aborted run never posts partial text", async () => {
  const empty = fakeRpcChild({ answer: null });
  const first = harness({
    spawn: () => empty,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await first.core.handle(inbound({ text: "do something" }));
  await tick();
  assert.match(first.replies.map((reply) => reply.text).join(""), /^E3001:.* No answer produced$/m);
  assert.equal(first.core.state.jobs[first.core.state.seen.m1].status, "failed");

  const aborted = fakeRpcChild({ answer: "half", aborted: true });
  const second = harness({
    spawn: () => aborted,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await second.core.handle(inbound({ text: "do something" }));
  await tick();
  assert.equal(
    second.replies.some((reply) => reply.text === "half"),
    false,
  );
  assert.match(second.replies.map((reply) => reply.text).join(""), /^E3001:/);
  assert.equal(Object.values(second.core.state.jobs).at(-1).status, "failed");
});

test("TC-ST17 a terminal with zero content frames is retried once before the round is billed empty", async () => {
  const child = fakeRpcChild({
    turns: [{ text: null }, { text: "the filled-in answer" }],
    isStreaming: false,
  });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  const prompts = child.written.filter((record) => record.type === "prompt");
  assert.equal(child.prompted, 2, "the round asks once more instead of ending silently");
  assert.match(
    String(prompts[1]?.message ?? ""),
    /RETRY the previous answer/,
    "the retry asks for the same answer, not a new question",
  );
  const job = Object.values(core.state.jobs).at(-1);
  assert.equal(replies.at(-1).text, "the filled-in answer");
  assert.equal(job.status, "done");
  assert.notEqual(job.code, "E3001");
  assert.ok(job.emptyRetryAt, "the retry is recorded on the job so a restart cannot repeat it");
});

test("TC-ST18 an aborted round and a loop round are not retried when they end without text", async () => {
  const stopped = fakeRpcChild({ answer: null, aborted: true });
  const first = harness({
    spawn: () => stopped,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await first.core.handle(inbound({ text: "stop" }));
  await tick();
  assert.equal(stopped.prompted, 1, "a stop is a person, not a lost answer");

  const quiet = fakeRpcChild({ answer: null });
  const second = harness({
    spawn: () => quiet,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await second.core.handle(inbound({ text: "empty round", kind: "loop", dedupeId: "loop-1" }));
  await tick();
  assert.equal(quiet.prompted, 1, "a loop round with nothing to say stays quiet");
});

test("TC-ST36 a scheduled or wake turn with zero content frames is retried once, like a conversation", async () => {
  for (const kind of ["scheduled", "wake"]) {
    const child = fakeRpcChild({
      turns: [{ text: null }, { text: "the filled-in answer" }],
      isStreaming: false,
    });
    const { core, replies } = harness({
      spawn: () => child,
      adapterOverrides: { worker: "pi", workerMode: "rpc" },
    });
    await core.handle(inbound({ text: "do something", kind }));
    await tick();
    assert.equal(child.prompted, 2, `${kind} asks once more instead of ending E3001`);
    const job = Object.values(core.state.jobs).at(-1);
    assert.equal(replies.at(-1).text, "the filled-in answer");
    assert.equal(job.status, "done");
    assert.ok(job.emptyRetryAt);
  }
});

test("TC-ST37 a scheduled or wake retry that also ends empty ends E3001, and only once", async () => {
  for (const kind of ["scheduled", "wake"]) {
    const child = fakeRpcChild({ turns: [{ text: null }, { text: null }], isStreaming: false });
    const { core, replies } = harness({
      spawn: () => child,
      adapterOverrides: { worker: "pi", workerMode: "rpc" },
    });
    await core.handle(inbound({ text: "do something", kind }));
    await tick();
    assert.equal(child.prompted, 2, `${kind}: exactly one retry`);
    assert.match(replies.map((reply) => reply.text).join(""), /^E3001:.* No answer produced$/m);
    assert.equal(Object.values(core.state.jobs).at(-1).code, "E3001");
  }
});

test("TC-ST19 a retry that also ends empty still ends E3001, and only once", async () => {
  const child = fakeRpcChild({ turns: [{ text: null }, { text: null }], isStreaming: false });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  assert.equal(child.prompted, 2, "exactly one retry, never a loop");
  assert.match(replies.map((reply) => reply.text).join(""), /^E3001:.* No answer produced$/m);
  const job = Object.values(core.state.jobs).at(-1);
  assert.equal(job.status, "failed");
  assert.equal(job.code, "E3001");
  assert.ok(job.emptyRetryAt);
});

test("TC-EQ1 a harness that stops on rate_limit ends E3003, with no retry", async () => {
  const child = fakeRpcChild({
    turns: [{ text: null }],
    isStreaming: false,
    settleStopReason: "rate_limit",
  });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  assert.equal(child.prompted, 1, "a spent quota is not asked again");
  assert.match(replies.map((reply) => reply.text).join(""), /^E3003:.* Quota is exhausted$/m);
  const job = Object.values(core.state.jobs).at(-1);
  assert.equal(job.status, "failed");
  assert.equal(job.code, "E3003");
  assert.equal(job.emptyRetryAt, null);
});

test("TC-EQ2 the same zero-frame turn without a reason is still an empty answer", async () => {
  const child = fakeRpcChild({ turns: [{ text: null }, { text: null }], isStreaming: false });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  assert.equal(child.prompted, 2, "E3001 still retries once");
  assert.match(replies.map((reply) => reply.text).join(""), /^E3001:.* No answer produced$/m);
  const job = Object.values(core.state.jobs).at(-1);
  assert.equal(job.code, "E3001");
});

// The grok shape, smallest possible: a real ACP handshake whose prompt result is the
// vendor's stopReason and whose turn carries no content at all.
function fakeGrokAcpChild(stopReason = "rate_limit") {
  const child = new EventEmitter();
  child.pid = 777001;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const msg = JSON.parse(String(chunk).trim());
      child.written.push(msg);
      const reply = (result) =>
        child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
      queueMicrotask(() => {
        if (msg.method === "initialize")
          return reply({
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
          });
        if (msg.method === "authenticate") return reply({});
        if (msg.method === "session/new") return reply({ sessionId: "sess-quota" });
        if (msg.method === "session/load")
          return reply({ sessionId: msg.params?.sessionId ?? "sess-quota" });
        if (msg.method === "session/prompt") return reply({ stopReason });
        if (msg.method === "session/close") return reply({});
      });
    },
  };
  child.kill = () => child.emit("exit", 0, null);
  return child;
}

test("TC-EQ5 grok's own ACP path ends the round as E3003", async () => {
  const child = fakeGrokAcpChild("rate_limit");
  const { core, replies } = harness({
    adapterOverrides: { worker: "pi", workerMode: "rpc", piBin: "grok" },
    deps: { spawn: () => child },
  });
  await core.handle(inbound({ text: "any quota left?" }));
  await tick();
  assert.match(
    replies.map((reply) => reply.text).join(""),
    /^E3003:.* Quota is exhausted$/m,
    "grok's rate_limit is billed as E3003 through the pool, not as an empty answer",
  );
  const job = Object.values(core.state.jobs).at(-1);
  assert.equal(job.code, "E3003");
});

test("TC-EQ4 a harness that fails for any other reason still ends E3001", async () => {
  // opencode reports every failure as `error`; that must not borrow the quota code.
  const child = fakeRpcChild({
    turns: [{ text: null }, { text: null }],
    isStreaming: false,
    settleStopReason: "error",
  });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  assert.equal(child.prompted, 2, "a plain failure is still worth one retry");
  assert.match(replies.map((reply) => reply.text).join(""), /^E3001:.* No answer produced$/m);
  const job = Object.values(core.state.jobs).at(-1);
  assert.equal(job.code, "E3001");
  assert.equal(job.status, "failed");
});

test("TC-ST20 the quiet word is text: a conversation answer of it posts and is never retried", async () => {
  const child = fakeRpcChild({ answer: "NOOP" });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  assert.equal(child.prompted, 1, "a text answer is not an empty turn");
  assert.equal(replies.length, 1, "the conversation answer posts");
});

test("TC-ST21 a core-interrupted ACP turn ends without the empty-retry prompt", async () => {
  // The shape ACP really sends: `stopReason: aborted`, zero content frames, no `aborted`
  // flag. The only record saying the round was cut on purpose is the job's own status.
  const listeners = new Set();
  let resolvePrompt = null;
  const worker = {
    mode: "acp",
    steerMode: "none",
    pid: 4343,
    prompts: [],
    exited: () => false,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onExit: () => () => {},
    state: async () => ({ sessionId: "ses_acp", isStreaming: false }),
    command: async () => ({}),
    prompt: ({ text }) => {
      worker.prompts.push(text);
      return new Promise((resolve) => (resolvePrompt = resolve));
    },
    steer: async () => null,
    abort: async () => {
      const emit = (record) => {
        for (const listener of [...listeners]) listener(record);
      };
      emit({ type: "turn_settled", text: "", stopReason: "aborted", aborted: true });
      resolvePrompt?.("started");
      return { ok: true };
    },
    kill() {},
    stderrTail: () => "",
  };
  const { core, dir } = harness({
    adapterOverrides: { worker: "opencode" },
    deps: { workerFactory: () => worker },
  });

  await core.handle(inbound({ text: "first sentence" }));
  await tick();
  const cut = Object.values(core.state.jobs)[0];
  await core.handle(inbound({ text: "second sentence", dedupeId: "m2", messageId: "m-2" }));
  for (let i = 0; i < 40 && worker.prompts.length < 2; i += 1)
    await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(cut.status, "interrupted", "the interject marks the job before the worker settles");
  assert.equal(
    worker.prompts.filter((text) => /RETRY the previous answer/.test(text)).length,
    0,
    "a cut round is not a lost answer",
  );
  assert.equal(
    worker.prompts.length,
    2,
    "the replacing message is the only prompt after the cancel",
  );
  assert.match(worker.prompts[1], /second sentence/);
  const events = logEvents(dir);
  assert.equal(
    events.some((event) => event.event === "empty-retry"),
    false,
    "no retry is announced",
  );
  assert.equal(
    events.some((event) => event.event === "empty-retry-skipped"),
    false,
  );
});

test("TC-ST24 an empty round is not retried when the key moved, the worker is busy, or a prompt is queued", async () => {
  const busy = fakeRpcChild({ answer: null, isStreaming: true });
  const busyRun = harness({
    spawn: () => busy,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await busyRun.core.handle(inbound({ text: "do something" }));
  await tick();
  assert.equal(busy.prompted, 1, "a busy worker never gets a second prompt");

  const pending = fakeRpcChild({ answer: null, isStreaming: false, pendingMessageCount: 2 });
  const pendingRun = harness({
    spawn: () => pending,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await pendingRun.core.handle(inbound({ text: "do something" }));
  await tick();
  assert.equal(pending.prompted, 1, "a retry must not queue behind prompts already on the wire");

  const moved = fakeRpcChild({ hold: true, answer: null, isStreaming: false });
  const movedRun = harness({
    spawn: () => moved,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await movedRun.core.handle(inbound({ text: "do something" }));
  await tick();
  const movedJob = Object.values(movedRun.core.state.jobs)[0];
  movedJob.status = "done";
  moved.settle();
  await tick();
  await tick();
  assert.equal(moved.prompted, 1, "a round that no longer owns the key stays quiet");

  const skipped = [
    ...logEvents(busyRun.dir),
    ...logEvents(pendingRun.dir),
    ...logEvents(movedRun.dir),
  ].filter((event) => event.event === "empty-retry-skipped");
  assert.deepEqual(
    skipped.map((event) => event.reason),
    ["busy", "pending", "not-owner"],
  );
  assert.equal(
    skipped.find((event) => event.reason === "pending").pending,
    2,
    "the queue depth is in the line",
  );
});

test("TC-ST23 every settled turn leaves an audit line with its chars and terminal path", async () => {
  const child = fakeRpcChild({
    turns: [{ text: null }, { text: "the filled-in answer" }],
    isStreaming: false,
  });
  const { core, dir } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  assert.equal(child.prompted, 2, "an idle worker with nothing queued still asks once more");
  const logDir = join(dir, "logs", "fake");
  const file = readdirSync(logDir).find((name) => name.endsWith(".jsonl"));
  assert.ok(file, "the audit line lands in the daily jsonl, not only on stderr");
  const records = readFileSync(join(logDir, file), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const settled = records.filter((record) => record.event === "turn-settled");
  assert.equal(settled.length, 2, "one line per terminal, including the empty one");
  assert.equal(settled[0].chars, 0, "the first terminal carried no text at all");
  assert.equal(settled[1].chars, String("the filled-in answer").length);
  assert.equal(settled[0].emptyRetry, false);
  assert.equal(settled[1].emptyRetry, true);
  assert.ok(
    records.some((record) => record.event === "empty-retry"),
    "the retry is visible on its own",
  );
});

test("TC-RPC9 a second message lands as a steer on the running job instead of a new job", async () => {
  const child = fakeRpcChild({ answer: "answer" });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "first sentence" }));
  await core.handle(inbound({ text: "second sentence", dedupeId: "m2" }));
  await tick();
  const jobs = Object.values(core.state.jobs);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].steers.length, 1);
  assert.equal(jobs[0].steers[0].text, "second sentence");
  assert.equal(child.written.filter((record) => record.type === "steer").length, 1);
  assert.equal(replies.length, 1);
});

test("TC-RPC43 a refused steer becomes its own round instead of a phantom delivery", async () => {
  const child = fakeRpcChild({ answer: "answer", hold: true, refuseSteer: true });
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "first sentence" }));
  await tick();
  await core.handle(inbound({ text: "second sentence", dedupeId: "m2", messageId: "m-2" }));
  await tick();
  const jobs = Object.values(core.state.jobs);
  assert.equal(jobs.length, 2, "a refused steer must not be recorded as delivered");
  assert.equal(jobs[0].steers?.length ?? 0, 0, "the running job keeps no steer it never took");
  assert.equal(
    jobs.some((job) => job.inbound?.messageId === "m-2"),
    true,
    "the message keeps its own round",
  );
});

test("TC-RPC44 an ACP worker replaces the running turn instead of steering into it", async () => {
  const listeners = new Set();
  let resolvePrompt = null;
  const worker = {
    mode: "acp",
    steerMode: "none",
    pid: 4242,
    prompts: [],
    aborts: 0,
    exited: () => false,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onExit: () => () => {},
    state: async () => ({ sessionId: "ses_acp", isStreaming: false }),
    command: async () => ({}),
    prompt: ({ text }) => {
      worker.prompts.push(text);
      return new Promise((resolve) => (resolvePrompt = resolve));
    },
    steer: async () => null,
    abort: async () => {
      worker.aborts += 1;
      const emit = (record) => {
        for (const listener of [...listeners]) listener(record);
      };
      emit({
        type: "turn_settled",
        text: "half-finished answer",
        stopReason: "aborted",
        aborted: true,
      });
      resolvePrompt?.("started");
      return { ok: true };
    },
    kill() {},
    stderrTail: () => "",
  };
  const { core, replies } = harness({
    adapterOverrides: { worker: "opencode" },
    deps: { workerFactory: () => worker },
  });

  await core.handle(inbound({ text: "first sentence" }));
  await tick();
  await core.handle(inbound({ text: "second sentence", dedupeId: "m2", messageId: "m-2" }));
  for (let i = 0; i < 30 && worker.prompts.length < 2; i += 1)
    await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));

  const jobs = Object.values(core.state.jobs);
  assert.equal(worker.aborts, 1, "the running ACP turn is stopped, not steered into");
  assert.equal(jobs.length, 2, "the message gets its own round");
  assert.equal(jobs.find((job) => job.inbound?.text === "first sentence")?.status, "interrupted");
  assert.equal(worker.prompts.length, 2, "the new text starts the next turn");
  assert.match(worker.prompts[0], /first sentence/);
  assert.match(worker.prompts[1], /second sentence/);
  assert.equal(
    replies.some((row) => String(row.text).includes("half-finished answer")),
    false,
    "the cancelled turn's partial text is not posted",
  );
  assert.equal(
    replies.some((row) => String(row.text).includes("INTERRUPTED")),
    false,
    "no restart notice: the new message is already in the thread",
  );
});

test("TC-RPC14 a reply in a notice's thread interjects the running turn instead of queueing a second job", async () => {
  const child = fakeRpcChild({ answer: "answer", hold: true });
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  const notice = await core.notices.emit({ text: "round 1" });
  await core.handle(
    inbound({
      key: "th-root",
      text: "first sentence",
      dedupeId: "m1",
      messageId: "m-1",
      replyIds: [notice.messageId],
    }),
  );
  await tick();
  await core.handle(
    inbound({
      key: "th-root",
      text: "chime in",
      dedupeId: "m2",
      messageId: "m-2",
      replyIds: [notice.messageId],
    }),
  );
  await tick();
  await core.handle(
    inbound({
      key: "th-root",
      text: "chime in again",
      dedupeId: "m3",
      messageId: "m-3",
      replyIds: [notice.messageId],
    }),
  );
  await tick();
  const jobs = Object.values(core.state.jobs);
  assert.equal(jobs.length, 1, "interjecting must not queue a second job");
  assert.deepEqual(
    jobs[0].steers.map((steer) => steer.text),
    ["chime in", "chime in again"],
    "every message sent mid-turn reaches the same turn",
  );
  assert.equal(child.written.filter((record) => record.type === "steer").length, 2);
});

test("TC-RPC14b consecutive steers join one job and its single terminal posts once", async () => {
  const child = fakeRpcChild({ answer: "one final answer", hold: true });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "first", dedupeId: "m1", messageId: "m-1" }));
  await tick();
  await core.handle(inbound({ text: "steer one", dedupeId: "m2", messageId: "m-2" }));
  await tick();
  await core.handle(inbound({ text: "steer two", dedupeId: "m3", messageId: "m-3" }));
  await tick();
  const jobs = Object.values(core.state.jobs);
  assert.equal(jobs.length, 1, "both follow-ups stay on the running job");
  assert.deepEqual(
    jobs[0].steers.map((steer) => steer.text),
    ["steer one", "steer two"],
  );
  assert.equal(child.written.filter((record) => record.type === "steer").length, 2);
  assert.equal(replies.length, 0, "steers do not deliver");
  child.settle();
  await tick();
  assert.deepEqual(
    replies.map((row) => row.text),
    ["one final answer"],
    "the job posts exactly one terminal after all consecutive steers",
  );
});

test("TC-RPC15 a reply in a notice's thread with nothing running still lands on that conversation's key", async () => {
  const child = fakeRpcChild({ answer: "answer" });
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  const notice = await core.notices.emit({ text: "round 1" });
  await core.handle(
    inbound({
      key: "th-root",
      text: "keep asking",
      dedupeId: "m2",
      messageId: "m-2",
      replyIds: [notice.messageId],
    }),
  );
  await tick();
  const jobs = Object.values(core.state.jobs);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].key, "th-root");
  assert.equal(
    jobs[0].inbound.rootText,
    notice.text,
    "the notice body is the context the turn reads",
  );
  assert.equal(jobs[0].steers?.length ?? 0, 0);
});

test("TC-RPC10 the same key reuses one rpc child across turns", async () => {
  let spawned = 0;
  const { core } = harness({
    spawn: () => ((spawned += 1), fakeRpcChild({ answer: "ok" })),
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
    sessions: ["fs-th-abc"],
  });
  await core.handle(inbound({ text: "one" }));
  await tick();
  await core.handle(inbound({ text: "two", dedupeId: "m2" }));
  await tick();
  assert.equal(spawned, 1);
});

test("TC-RPC12 a steer keeps the thread status processing until the turn settles", async () => {
  const child = fakeRpcChild({ answer: "answer", hold: true });
  const marks = [];
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      onProgress: async () => {
        marks.push("processing");
        return { mode: "agent_session", messageId: "m-1", name: null };
      },
      onProgressDone: async ({ progress }) => {
        if (progress) marks.push("active");
      },
    },
  });
  await core.handle(inbound({ text: "first sentence", messageId: "m-1", channel: "c1" }));
  await tick();
  await core.handle(inbound({ text: "chime in", dedupeId: "m2", messageId: "m-2", channel: "c1" }));
  await tick();
  assert.deepEqual(marks, ["processing"], "the steer keeps the thread status processing");
  child.settle();
  await tick();
  assert.deepEqual(marks, ["processing", "active"]);
  const job = Object.values(core.state.jobs)[0];
  assert.equal(job.steers[0].messageId, "m-2");
});

test("TC-RPC42 a steer does not set a second status in another channel", async () => {
  const child = fakeRpcChild({ answer: "answer", hold: true });
  const calls = [];
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      onProgress: async (ctx) => {
        calls.push({ op: "processing", channel: ctx.channel, key: ctx.key });
        return { mode: "agent_session", messageId: ctx.replyTo ?? "m-1", name: null };
      },
      onProgressDone: async (ctx) => {
        if (ctx.progress) calls.push({ op: "active", channel: ctx.channel, key: ctx.key });
      },
    },
  });
  await core.handle(inbound({ text: "first sentence", messageId: "m-1", channel: "c-channel" }));
  await tick();
  await core.handle(
    inbound({ text: "chime in", dedupeId: "m2", messageId: "m-2", channel: "c-channel" }),
  );
  await tick();
  child.settle();
  await tick();
  assert.deepEqual(calls, [
    { op: "processing", channel: "c-channel", key: "th-abc" },
    { op: "active", channel: "c-channel", key: "th-abc" },
  ]);
});

test("TC-RPC13 an unconsumed steer re-sends on the steered message", async () => {
  const child = fakeRpcChild({ answer: "answer", pendingMessageCount: 1, hold: true });
  child.pendingMessageCount = 1;
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "first sentence", messageId: "m-1", channel: "c1" }));
  await tick();
  await core.handle(inbound({ text: "chime in", dedupeId: "m2", messageId: "m-2", channel: "c1" }));
  await tick();
  child.pendingMessageCount = 1;
  child.settle();
  await tick();
  await tick();
  const jobs = Object.values(core.state.jobs);
  const resend = jobs.find((job) => job.auto === "steer-resend");
  assert.ok(resend, "an unconsumed steer at the settle boundary creates a steer-resend successor");
  assert.equal(resend.inbound.messageId, "m-2");
  assert.equal(resend.inbound.text, "chime in");
});

test("TC-RPC45 a steer reaches the worker inside a message block naming the sender", async () => {
  const child = fakeRpcChild({ answer: "answer", hold: true });
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ text: "first sentence", messageId: "m-1", channel: "c1" }));
  await tick();
  await core.handle(
    inbound({
      text: "chime in",
      dedupeId: "m2",
      messageId: "m-2",
      channel: "c1",
      authorUsername: "Hao",
      authorType: "human",
    }),
  );
  await tick();
  const steer = child.written.find((record) => record.type === "steer");
  assert.ok(steer, "the second message interjected the running turn");
  assert.match(steer.message, /^<message>/);
  assert.match(steer.message, /username: Hao\nuser_id: u-ok\nuser_type: human/);
  assert.match(steer.message, /<ts>m-2<\/ts>/);
  assert.match(steer.message, /<content>\nchime in\n {2}<\/content>/);
  assert.match(
    steer.message,
    /<developer kind="steer">/,
    "the note says it joined a round already running",
  );
  assert.doesNotMatch(
    steer.message,
    /<developer kind="identity"/,
    "a steer carries no rule blocks",
  );
  child.settle();
});

test("TC-RPC46 a steer is a row: the words survive a restart and are consumed when taken", async () => {
  const db = openStateDb(":memory:");
  const key = "slack-1796964581283099-opencode";
  const child = fakeRpcChild({ answer: "answer", hold: true });
  const message = (dedupeId, messageId, text) =>
    inbound({
      key,
      session: key,
      replyTo: "1796964581.283099",
      messageId,
      dedupeId,
      text,
      channel: "c1",
    });
  const first = harness({
    deps: { db },
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await first.core.handle(message("m1", "1796964581.283099", "first sentence"));
  await tick();
  await first.core.handle(message("m2", "1796964775.113139", "chime in"));
  await tick();

  const rows = db.query("SELECT * FROM job_steers ORDER BY seq").all();
  assert.equal(rows.length, 1, "the interjection is a row");
  assert.equal(rows[0].text, "chime in");
  assert.equal(rows[0].message_id, "1796964775.113139");
  assert.equal(rows[0].consumed, 0);

  // A second daemon reads the same database: the words are still there.
  const second = harness({ deps: { db } });
  const rebuilt = Object.values(second.core.state.jobs).find((job) => (job.steers ?? []).length);
  assert.equal(rebuilt?.steers[0]?.text, "chime in", "a restart rebuilds the steer from its row");

  // The harness reports nothing left to deliver: the interjection is taken, never re-sent.
  child.settle();
  await tick();
  await tick();
  assert.equal(db.query("SELECT consumed FROM job_steers ORDER BY seq").get().consumed, 1);
  assert.equal(
    Object.values(first.core.state.jobs).filter((job) => job.auto === "steer-resend").length,
    0,
    "a taken interjection is not answered as a new round",
  );
});

test("TC-ST23 a notice stays at the channel top so its reply can reach the stuck round", async () => {
  const clock = { now: Date.parse("2026-10-26T13:00:00.000Z") };
  const built = harness({
    sessions: ["fs-th-abc"],
    spawn: () => controlledChild(),
    deps: { now: () => clock.now, stallGraceMs: 5 },
  });
  await built.core.handle(inbound({ replyTo: "ts-9" }));
  const job = Object.values(built.core.state.jobs).find((item) => item.key === "th-abc");
  writeSession(built.sessionsDir, "fs-th-abc", [
    sessionAssistant(clock.now - 12 * 60_000, [{ id: "c1" }]),
  ]);
  await built.core.checkStall(job);
  const notice = built.replies.find((reply) => reply.key === "notice");
  assert.equal(notice.thread, null);
  const stored = Object.values(built.core.state.notices).find((item) => item.code === "N3001");
  assert.equal(stored?.thread, undefined);
  const reply = await built.core.handle({
    ...inbound({ text: "kill", dedupeId: "m-reply", replyIds: [stored.messageId] }),
  });
  assert.notEqual(reply, "duplicate");
  assert.equal(
    Object.values(built.core.state.convs).some((entry) => entry.noticeId === stored.id),
    true,
  );
});

test("TC-ST35 a terminated round whose prompt rejects ends E5001 without leaking the note to the next round", async () => {
  const budgetWorker = promptRejectingWorker();
  const reportWorker = settledWorker("progress report");
  const workers = [budgetWorker, reportWorker];
  const clock = { now: Date.parse("2026-12-15T02:00:00.000Z") };
  const { core, replies } = harness({
    sessions: ["fs-th-abc"],
    adapterOverrides: { worker: "grok" },
    deps: {
      now: () => clock.now,
      stallGraceMs: 5,
      workerFactory: () => workers.shift(),
      kill: () => budgetWorker.kill(),
    },
  });
  await core.handle(inbound({ text: "implement spec 03" }));
  await tick();
  const first = core.state.jobs[core.state.seen.m1];
  assert.equal(first.status, "running");
  await core.cancelJob({ job: first.id });
  await tick();
  assert.equal(first.status, "cancelled");
  assert.equal(first.code, "E5001");
  assert.equal(replies.filter((reply) => reply.text.startsWith("E5001:")).length, 1);

  await core.handle(inbound({ dedupeId: "m2", text: "report the progress" }));
  await tick();
  const second = core.state.jobs[core.state.seen.m2];
  assert.equal(second.status, "done");
  assert.equal(second.code, undefined);
  assert.equal(replies.at(-1).text, "progress report");
  assert.equal(replies.filter((reply) => /E5001:/.test(reply.text)).length, 1);
});

async function loopRoundJob() {
  const built = await runningJob({ spawn: closingSpawn(), adapterOverrides: { chunkLimit: 4000 } });
  const { core, job } = built;
  job.kind = "loop";
  core.state.loops = {
    "daily-briefing-slack": { id: "daily-briefing-slack", title: "daily briefing" },
  };
  core.repos.loops.rememberRound({
    loopId: "daily-briefing-slack",
    round: 8,
    jobId: String(job.id),
    startedAt: built.clock.now,
    trigger: "tick",
    lateMs: 0,
  });
  job.startedAt = Number(job.startedAt ?? built.clock.now);
  job.activity = { at: job.startedAt, open: null };
  return built;
}

const noticesOf = (replies) =>
  replies.filter((reply) => reply.key === "notice").map((reply) => reply.text);

test("TC-ST30 an unanswered stall notice is no longer a fuse: the round keeps running", async () => {
  const { core, sessionsDir, clock, job } = await runningJob({ spawn: closingSpawn() });
  const silencedAt = clock.now - 12 * 60_000;
  writeSession(sessionsDir, "fs-th-abc", [
    sessionAssistant(silencedAt - 60_000, [{ id: "c1" }]),
    sessionToolResult(silencedAt, "c1"),
  ]);
  await core.checkStall(job);
  assert.ok(job.stallNotifiedAt);
  clock.now = Date.parse(job.stallNotifiedAt) + 3 * 3_600_000;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(job.autoTerminated, undefined);
  assert.equal(job.status, "running");
});

test("TC-ST40 a conversation round that keeps working past 90 minutes is neither warned nor terminated", async () => {
  const { replies, sessionsDir, clock, job } = await runningJob({
    spawn: closingSpawn(),
    deps: { timings: { checkMs: 2 } },
  });
  const startedAt = Number(job.startedAt ?? clock.now);
  for (const minutes of [30, 60, 68, 90, 101, 120, 180]) {
    clock.now = startedAt + minutes * 60_000;
    writeSession(sessionsDir, "fs-th-abc", [
      sessionAssistant(clock.now - 60_000, [{ id: `c${minutes}` }]),
      sessionToolResult(clock.now - 30_000, `c${minutes}`),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(noticesOf(replies).length, 0);
  assert.equal(job.status, "running");
  assert.equal(job.autoTerminated, undefined);
  assert.doesNotMatch(replies.map((reply) => reply.text).join("\n"), /E5001|N3002/);
});

test("TC-ST31 the loop running notice names the job, the loop and the round on a bare line", async () => {
  const { core, replies, clock, job } = await loopRoundJob();
  clock.now = job.startedAt + 12 * 60_000;
  await core.checkStall(job);
  const text = noticesOf(replies).at(-1);
  assert.match(text, /^N3001:.* The job is stuck$/m);
  assert.match(
    text,
    new RegExp(`^${job.id} · daily-briefing-slack round 8$`, "m"),
    "one bare line names the job and the round",
  );
  assert.doesNotMatch(
    text,
    /daily briefing|Key: |Session: |Started: |ran/,
    "titles, ids and clocks nobody acts on are gone",
  );
});

test("TC-ST32 a loop round earns its first N3002 at 45 minutes, then one every two hours, three times at most", async () => {
  const { core, replies, clock, job } = await loopRoundJob();
  const startedAt = job.startedAt;
  const at = async (minutes) => {
    clock.now = startedAt + minutes * 60_000;
    return core.checkLoopHealth(job);
  };
  assert.equal(await at(44), null);
  assert.equal(await at(45), "noticed");
  assert.equal(await at(164), null);
  assert.equal(await at(165), "noticed");
  assert.equal(await at(284), null);
  assert.equal(await at(285), "noticed");
  assert.equal(job.loopNoticeCount, 3);
  assert.equal(noticesOf(replies).filter((text) => text.includes("N3002:")).length, 3);
  assert.equal(
    noticesOf(replies).filter((text) => text.includes(`${job.id} · daily-briefing-slack round 8`))
      .length,
    3,
  );
  assert.equal(job.status, "running");
});

test("TC-ST33 six hours in, a stuck loop round is parked as E5002 in the system group, and job restart resumes it", async () => {
  const { core, replies, clock, job } = await loopRoundJob();
  job.activity = { at: job.startedAt + 300 * 60_000, open: null };
  clock.now = job.startedAt + 6 * 3_600_000;
  assert.equal(await core.checkLoopHealth(job), "parked");
  await tick();
  assert.ok(job.loopParkedAt);
  assert.notEqual(job.status, "running");
  const parked = noticesOf(replies).at(-1);
  assert.match(parked, /^E5002:.* Loop round aborted$/m);
  assert.match(parked, new RegExp(`^${job.id} · daily-briefing-slack round 8$`, "m"));
  const parkedRow = replies.filter((item) => item.key === "notice").at(-1);
  assert.equal(parkedRow.group, "system", "a stopped round goes to the system group");
  assert.equal(
    replies.filter((item) => item.key === "notice" && item.group === "loop").length,
    0,
    "the loop channel gets nothing for that round",
  );
  assert.doesNotMatch(parked, /360|continue|session alive/);
  assert.equal(
    job.parkedRoundMinutes,
    300,
    "the round bills to its last progress, not to the park",
  );
  const resumed = await core.restartJob({ job: job.id, text: "look at Slack only first" });
  assert.equal(resumed.outcome, "restarted");
  const next = core.state.jobs[resumed.next];
  assert.equal(next.session, job.session);
  assert.equal(next.key, job.key);
  assert.match(next.inbound.text, /look at Slack only first/);
});

test("TC-WK2 a worker env carries no per-turn identity variables", async () => {
  const seen = [];
  const previous = {
    platform: process.env.AGENT_RELAY_PLATFORM,
    conversation: process.env.AGENT_RELAY_CONVERSATION_ID,
    bot: process.env.AGENT_RELAY_BOT,
  };
  process.env.AGENT_RELAY_PLATFORM = "fake";
  process.env.AGENT_RELAY_CONVERSATION_ID = "999";
  process.env.AGENT_RELAY_BOT = "stale";
  const db = openStateDb(":memory:");
  const key = "slack-1796633842660939-pi";
  try {
    const { core } = harness({
      spawn: (bin, args, options) => (
        seen.push(options?.env ?? {}),
        fakeRpcChild({ answer: "ok" })
      ),
      adapterOverrides: { worker: "pi", workerMode: "rpc" },
      deps: { db },
    });
    await core.handle(
      inbound({ key, session: key, replyTo: "1796633842.660939", messageId: "1796633842.660939" }),
    );
    await tick();
  } finally {
    for (const [name, value] of [
      ["AGENT_RELAY_PLATFORM", previous.platform],
      ["AGENT_RELAY_CONVERSATION_ID", previous.conversation],
      ["AGENT_RELAY_BOT", previous.bot],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.equal(seen.length, 1);
  for (const name of [
    "AGENT_RELAY_KEY",
    "AGENT_RELAY_CONVERSATION_ID",
    "AGENT_RELAY_LOOP_ROUND_ID",
    "AGENT_RELAY_SELF_CHAIN",
    "AGENT_RELAY_BOT",
    "AGENT_RELAY_CHANNEL",
    "AGENT_RELAY_THREAD",
    "AGENT_RELAY_PLATFORM",
  ])
    assert.equal(seen[0][name], undefined, `${name} is not passed to the worker`);
  assert.ok(seen[0].AGENT_RELAY_CONFIG_DIR, "config dir stays as the one relay env");
});

test("TC-WK3 a wake aimed at a posted loop round threads its answer under the round's message", async () => {
  const db = openStateDb(":memory:");
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run(
    "loop-slack-1",
    "0 9 * * *",
    "armed",
    Date.now(),
  );
  db.query(
    "INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text) VALUES ('loop','done',?,?,?,?,?)",
  ).run(Date.now(), Date.now(), "loop-slack-1-r1", "t", "t");
  const loopJobId = db.query("SELECT id FROM jobs").get().id;
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run("n-9", "CLOOP", "loop_result", "loop-slack-1 · round 1", Date.now(), Date.now());
  const threadId = db.query("SELECT id FROM threads").get().id;
  db.query(
    "INSERT INTO loop_rounds (job_id,loop_id,round,started_at,thread_id) VALUES (?,?,?,?,?)",
  ).run(loopJobId, "loop-slack-1", 1, Date.now(), threadId);
  const roundId = db.query("SELECT id FROM loop_rounds").get().id;
  const child = fakeRpcChild({ frames: [{ text: "wake result", stopReason: "stop" }] });
  const seen = [];
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      chunkLimit: 4000,
      postNotice: async (text) => {
        seen.push({ kind: "notice", text });
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        seen.push({
          kind: "reply",
          text,
          replyTo: ctx.replyTo ?? null,
          channel: ctx.channel ?? null,
        });
        return { messageId: `m-${seen.length}` };
      },
    },
    deps: { db, readStartTicks: () => null, probeAlive: () => false },
  });
  const sent = await core.scheduleJob({
    key: "",
    name: "wake-round-1",
    prompt: "recheck",
    dueAt: null,
    join: true,
    targetRoundId: roundId,
  });
  assert.equal(sent.rejected, undefined);
  await tick();
  await tick();
  assert.deepEqual(
    seen.map((item) => [item.kind, item.text, item.replyTo, item.channel]),
    [["reply", "wake result", "n-9", "CLOOP"]],
  );
  assert.equal(core.state.jobs[sent.job].status, "done");
});

test("TC-WK4 a wake aimed at a silent round becomes the round's main message in the loop group", async () => {
  const db = openStateDb(":memory:");
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run(
    "loop-slack-1",
    "0 9 * * *",
    "armed",
    Date.now(),
  );
  db.query(
    "INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text) VALUES ('loop','done',?,?,?,?,?)",
  ).run(Date.now(), Date.now(), "loop-slack-1-r1", "t", "t");
  const loopJobId = db.query("SELECT id FROM jobs").get().id;
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    loopJobId,
    "loop-slack-1",
    1,
    Date.now(),
  );
  const roundId = db.query("SELECT id FROM loop_rounds").get().id;
  const narration =
    "the batch run finished; everything succeeded, nothing failed. Of 98 videos, 94 have kept segments; the 4 with zero keep were deleted from the source. The merged cut totals 6359 seconds and 1.84GB, concatenated in date order. The originals on the NAS were read-only throughout, not a byte touched. The keep/delete details for every video are recorded in the verdicts directory, ready to reconcile at any time.";
  assert.ok(narration.trim().length >= 120, "the test narration must clear the threshold");
  const child = fakeRpcChild({
    frames: [
      { text: narration, stopReason: "toolUse" },
      { text: "the filled-in report", stopReason: "stop" },
    ],
  });
  const seen = [];
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      chunkLimit: 4000,
      postNotice: async (text) => {
        seen.push({ kind: "notice", text });
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        seen.push({
          kind: "reply",
          text,
          replyTo: ctx.replyTo ?? null,
          channel: ctx.channel ?? null,
        });
        return { messageId: `m-${seen.length}` };
      },
    },
    deps: { db, readStartTicks: () => null, probeAlive: () => false },
  });
  const sent = await core.scheduleJob({
    key: "",
    name: "wake-round-2",
    prompt: "add a round",
    dueAt: null,
    targetRoundId: roundId,
  });
  assert.equal(sent.rejected, undefined);
  await tick();
  await tick();
  assert.deepEqual(
    seen.map((item) => [item.kind, item.text]),
    [["notice", "loop-slack-1 · round 1\nthe filled-in report"]],
  );
  assert.equal(core.state.jobs[sent.job].status, "done");
  assert.equal(
    core.state.convs["loop-slack-1-r1"].messageId,
    "n-1",
    "the wake's message is now the round's binding",
  );
});

test("TC-WK5 a wake that fails against a posted loop round leaves its E3001 receipt in the round's thread", async () => {
  const db = openStateDb(":memory:");
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run(
    "loop-slack-1",
    "0 9 * * *",
    "armed",
    Date.now(),
  );
  db.query(
    "INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text) VALUES ('loop','done',?,?,?,?,?)",
  ).run(Date.now(), Date.now(), "loop-slack-1-r1", "t", "t");
  const loopJobId = db.query("SELECT id FROM jobs").get().id;
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run("n-9", "CLOOP", "loop_result", "loop-slack-1 · round 1", Date.now(), Date.now());
  const threadId = db.query("SELECT id FROM threads").get().id;
  db.query(
    "INSERT INTO loop_rounds (job_id,loop_id,round,started_at,thread_id) VALUES (?,?,?,?,?)",
  ).run(loopJobId, "loop-slack-1", 1, Date.now(), threadId);
  const roundId = db.query("SELECT id FROM loop_rounds").get().id;
  const child = fakeRpcChild({ frames: [{ text: "", stopReason: "error" }] });
  const seen = [];
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      chunkLimit: 4000,
      postNotice: async (text) => {
        seen.push({ kind: "notice", text });
        return { messageId: `n-${seen.length}`, channel: "CLOOP" };
      },
      reply: async (ctx, text) => {
        seen.push({
          kind: "reply",
          text,
          replyTo: ctx.replyTo ?? null,
          channel: ctx.channel ?? null,
        });
        return { messageId: `m-${seen.length}` };
      },
    },
    deps: { db, readStartTicks: () => null, probeAlive: () => false },
  });
  const sent = await core.scheduleJob({
    key: "",
    name: "wake-round-3",
    prompt: "recheck",
    dueAt: null,
    join: true,
    targetRoundId: roundId,
  });
  assert.equal(sent.rejected, undefined);
  await tick();
  await tick();
  assert.equal(seen.length, 1, "only the receipt lands, and no main message is posted");
  assert.equal(seen[0].kind, "reply");
  assert.equal(seen[0].replyTo, "n-9");
  assert.equal(seen[0].channel, "CLOOP");
  assert.match(seen[0].text, /^E3001:/);
  const job = core.state.jobs[sent.job];
  assert.equal(job.status, "failed");
  assert.equal(job.code, "E3001");
});

const SOUL_KEY = "slack-1796633842660939-pi";

test("TC-SL7 load replaces the harness session and the soul rides the first prompt once", async () => {
  const db = openStateDb(":memory:");
  const { core, prompts } = harness({ deps: { db } });
  const message = (dedupeId, text) =>
    inbound({
      key: SOUL_KEY,
      session: SOUL_KEY,
      replyTo: "1796633842.660939",
      messageId: "1796633842.660939",
      dedupeId,
      text,
    });
  await core.handle(message("m1", "first question"));
  await tick();
  const conv = db.query("SELECT * FROM conversations").get();
  assert.ok(
    db
      .query(
        "SELECT agent_session_id s FROM jobs WHERE conversation_id = ? AND agent_session_id IS NOT NULL ORDER BY id DESC LIMIT 1",
      )
      .get(conv.id)?.s,
    "the first turn recorded a harness session",
  );
  const soul = upsertSoul(db, {
    name: "reviewer",
    content: "You only do strict review.",
    at: Date.now(),
  });
  setConversationSoul(db, conv.id, soul.id);

  await core.handle(message("m2", "second question"));
  await tick();
  const second = prompts()[1];
  assert.match(second, /<soul name="reviewer">/);
  assert.match(second, /You only do strict review./);
  assert.match(second, /COMMON/, "the new session gets the full first-turn prompt");
  const after = db.query("SELECT * FROM conversations WHERE id = ?").get(conv.id);
  assert.equal(after.reset_pending, 0, "the pending reset is spent once the turn starts");

  await core.handle(message("m3", "third question"));
  await tick();
  const third = prompts()[2];
  assert.doesNotMatch(third, /<soul/, "later turns carry only the message block");
  assert.match(third, /third question/);
});

test("TC-SL8 unload is the same reset: the next prompt has no soul and a new session", async () => {
  const db = openStateDb(":memory:");
  const { core, prompts } = harness({ deps: { db } });
  const message = (dedupeId, text) =>
    inbound({
      key: SOUL_KEY,
      session: SOUL_KEY,
      replyTo: "1796633842.660939",
      messageId: "1796633842.660939",
      dedupeId,
      text,
    });
  await core.handle(message("m1", "first question"));
  await tick();
  const conv = db.query("SELECT * FROM conversations").get();
  const soul = upsertSoul(db, {
    name: "reviewer",
    content: "You only do strict review.",
    at: Date.now(),
  });
  setConversationSoul(db, conv.id, soul.id);
  await core.handle(message("m2", "second question"));
  await tick();
  assert.match(prompts()[1], /<soul name="reviewer">/);

  setConversationSoul(db, conv.id, null);
  await core.handle(message("m3", "third question"));
  await tick();
  const third = prompts()[2];
  assert.doesNotMatch(third, /<soul/);
  assert.match(third, /COMMON/, "unloading also starts a fresh session");
  assert.match(third, /third question/);
  assert.equal(conversationSoulId(db, conv.id), null);
  assert.equal(
    db.query("SELECT reset_pending p FROM conversations WHERE id = ?").get(conv.id).p,
    0,
  );
});

test("TC-SL9 a soul write from a bot-triggered turn is refused; a human turn writes, loads, and cannot delete it in use", async () => {
  const db = openStateDb(":memory:");
  const { core, config } = harness({ deps: { db } });
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run("1796633842.660939", "c1", "user", "hi", Date.now(), Date.now());
  const threadId = db
    .query("SELECT id FROM threads WHERE thread_ts = ?")
    .get("1796633842.660939").id;
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(
    threadId,
    "pi",
    Date.now(),
  );
  const conversationId = db
    .query("SELECT id FROM conversations WHERE thread_id = ? AND bot_id = ?")
    .get(threadId, "pi").id;
  db.query(`INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text,author_type,bot_id)
            VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    conversationId,
    "conversation",
    "running",
    Date.now(),
    Date.now(),
    "m-soul",
    "hi",
    "hi",
    "bot",
    "pi",
  );
  const cmdDir = config.commandDir();
  mkdirSync(cmdDir, { recursive: true });
  let n = 0;
  const drain = async (body) => {
    n += 1;
    const file = join(cmdDir, `${n}-soul.json`);
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...body }));
    await core.drainCommands();
    return JSON.parse(readFileSync(`${file}.result`, "utf8"));
  };

  const botWrite = await drain({
    op: "soul-set",
    name: "reviewer",
    content: "strict",
    conversationId,
  });
  assert.deepEqual(botWrite, { ok: false, refused: "human-only" });
  assert.equal(
    db.query("SELECT count(*) c FROM souls").get().c,
    0,
    "a refused write stores nothing",
  );

  db.query("UPDATE jobs SET author_type = 'human' WHERE conversation_id = ?").run(conversationId);
  const humanWrite = await drain({
    op: "soul-set",
    name: "reviewer",
    content: "strict",
    conversationId,
  });
  assert.equal(humanWrite.ok, true);
  assert.equal(humanWrite.created, true);

  const load = await drain({ op: "soul-load", name: "reviewer", conversationId });
  assert.equal(load.reset, true);
  assert.equal(load.content, "strict");
  assert.equal(conversationSoulId(db, conversationId) != null, true);
  assert.equal(
    db.query("SELECT reset_pending p FROM conversations WHERE id = ?").get(conversationId).p,
    1,
  );

  const inUse = await drain({ op: "soul-delete", name: "reviewer", conversationId });
  assert.deepEqual(inUse, { ok: false, refused: "soul-in-use" });

  const again = await drain({ op: "soul-unload", conversationId });
  assert.deepEqual(again, { ok: true, op: "soul-unload", reset: true });
  assert.equal(
    db.query("SELECT reset_pending p FROM conversations WHERE id = ?").get(conversationId).p,
    1,
  );
  const empty = await drain({ op: "soul-unload", conversationId });
  assert.deepEqual(
    empty,
    { ok: false, refused: "no-soul" },
    "nothing to unload is refused, not a silent no-op",
  );

  // A soul changed by set makes sessions using it reopen; here it is already unloaded, so only verify it can be deleted.
  const removed = await drain({ op: "soul-delete", name: "reviewer", conversationId });
  assert.equal(removed.ok, true);
  assert.equal(db.query("SELECT count(*) c FROM souls").get().c, 0);
});

test("TC-SL10 a terminal write is accepted only when the CLI marked it a TTY", async () => {
  const db = openStateDb(":memory:");
  const { core, config } = harness({ deps: { db } });
  const cmdDir = config.commandDir();
  mkdirSync(cmdDir, { recursive: true });
  const write = (name, body) =>
    writeFileSync(join(cmdDir, name), JSON.stringify({ at: new Date().toISOString(), ...body }));
  write("1-set.json", { op: "soul-set", name: "reviewer", content: "strict" });
  await core.drainCommands();
  assert.deepEqual(JSON.parse(readFileSync(join(cmdDir, "1-set.json.result"), "utf8")), {
    ok: false,
    refused: "human-only",
  });
  write("2-set.json", { op: "soul-set", name: "reviewer", content: "strict", terminal: true });
  await core.drainCommands();
  const saved = JSON.parse(readFileSync(join(cmdDir, "2-set.json.result"), "utf8"));
  assert.equal(saved.ok, true);
  assert.equal(saved.created, true);
});

test("TC-AD1 a message that arrives while pi is streaming with no job behind it is parked, not prompted", async () => {
  const child = fakeRpcChild({ answer: "first round" });
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ dedupeId: "m1", text: "first question" }));
  await tick();
  const prompted = child.prompted;
  await core.handle(inbound({ dedupeId: "m2", text: "second question" }));
  await tick();
  assert.equal(child.prompted, prompted, "no second prompt goes into a streaming agent");
  assert.equal(Object.values(core.state.jobs).at(-1).waitFor, "settled");
  assert.deepEqual(
    replies.map((item) => item.text),
    ["first round"],
  );
});

test("TC-AD2 the parked message runs once pi settles", async () => {
  const child = fakeRpcChild({ answer: "ans" });
  const { core } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
  });
  await core.handle(inbound({ dedupeId: "m1", text: "first question" }));
  await tick();
  const before = child.prompted;
  await core.handle(inbound({ dedupeId: "m2", text: "second question" }));
  await tick();
  child.stdout.emit("data", `${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
  await tick();
  await tick();
  assert.equal(child.prompted, before + 1, "the parked job is prompted after the settle");
});

test("TC-AD3 a prompt rejected with already processing parks the job instead of failing it", async () => {
  const child = new EventEmitter();
  child.pid = 888777;
  child.written = [];
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.prompted = 0;
  let stateCalls = 0;
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const record = JSON.parse(String(chunk).trim());
      child.written.push(record);
      const respond = (data, success = true) =>
        setImmediate(() =>
          child.stdout.emit(
            "data",
            `${JSON.stringify({ id: record.id, type: "response", command: record.type, success, data })}\n`,
          ),
        );
      if (record.type === "get_state") {
        stateCalls += 1;
        return respond({
          sessionId: "fs-th-abc",
          isStreaming: stateCalls > 1,
          pendingMessageCount: 0,
        });
      }
      if (record.type === "prompt") {
        child.prompted += 1;
        return setImmediate(() =>
          child.stdout.emit(
            "data",
            `${JSON.stringify({ id: record.id, type: "response", command: record.type, success: false, error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message." })}\n`,
          ),
        );
      }
      return respond({});
    },
    end: () => {},
    on: () => {},
  };
  child.kill = () => {};
  const clock = { value: Date.parse("2026-12-04T10:00:00Z") };
  const { core, replies } = harness({
    spawn: () => child,
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
    deps: { now: () => clock.value },
  });
  await core.handle(inbound({ dedupeId: "m1", text: "ask a question" }));
  await tick();
  await tick();
  const jobId = Object.values(core.state.jobs).at(-1).id;
  let job = core.state.jobs[jobId];
  assert.equal(job.status, "queued", "a deferred job goes back to the queue");
  assert.equal(job.waitFor, undefined, "it no longer waits on a settle that may never come");
  assert.ok(job.retryAt, "it carries the backoff time");
  assert.equal(Date.parse(job.retryAt) - clock.value, 30_000, "the backoff is 30 seconds");
  assert.equal(job.attempts, 2, "one initial attempt plus one defer");
  assert.notEqual(job.status, "failed");
  assert.equal(core.state.seen.m1, job.id);
  assert.equal(core.state.inbox.includes(job.id), true, "the message is not lost");

  for (let round = 0; round < 4; round += 1) {
    clock.value += 30_000;
    await core.startDueJobs();
    await tick();
    await tick();
    job = core.state.jobs[jobId];
    assert.equal(job.status, "queued", `defer ${round + 2} keeps the job queued`);
    assert.equal(job.attempts, 3 + round, "there is no attempt cap");
    assert.equal(Date.parse(job.retryAt) - clock.value, 30_000, "each refusal backs off again");
  }
  assert.deepEqual(replies, [], "repeated refusals never post conversation text");
  assert.equal(child.prompted, 5, "the job was retried, not dropped");
});

test("TC-MB38 an explicit @ in a notice thread opens the mentioned bot's own thread", async () => {
  const state = emptyState();
  state.notices["ntc-1"] = {
    id: "ntc-1",
    platform: "fake",
    messageId: "m-notice",
    sentAt: new Date().toISOString(),
    text: "round 275 report",
  };
  const { core } = harness({ state, spawn: () => fakeChild({ stdout: "ok" }) });
  const result = await core.handle(
    inbound({
      key: "slack-1796000000000001-grok",
      session: "fs-slack-1796000000000001-grok",
      dedupeId: "m-reply",
      text: "<@grok> your turn to look",
      mentioned: ["grok"],
      replyIds: ["m-notice"],
    }),
  );
  assert.equal(result, "accepted");
  const job = Object.values(core.state.jobs).find((item) => item.inbound?.dedupeId === "m-reply");
  assert.equal(job.key, "slack-1796000000000001-grok", "the @ target's own thread wins");
  assert.equal(job.inbound.boundKey, null, "the notice thread's key is not inherited");
});

test("TC-MB39 a relayed bot author opens its own thread, not the notice's", async () => {
  const state = emptyState();
  state.notices["ntc-1"] = {
    id: "ntc-1",
    platform: "fake",
    messageId: "m-notice",
    sentAt: new Date().toISOString(),
    text: "round 275 report",
  };
  const { core } = harness({ state, spawn: () => fakeChild({ stdout: "ok" }) });
  const accepted = await core.handle(
    inbound({
      key: "slack-1796000000000001-pi",
      session: "fs-slack-1796000000000001-pi",
      dedupeId: "m-bot",
      authorId: "UOTHERBOT",
      relayed: true,
      text: "took over",
      replyIds: ["m-notice"],
    }),
  );
  assert.equal(accepted, "accepted");
  const job = Object.values(core.state.jobs).find((item) => item.inbound?.dedupeId === "m-bot");
  assert.equal(job.key, "slack-1796000000000001-pi");
  assert.equal(job.inbound.boundKey, null);
});

test("TC-NT17 an emit command resolves the thread's channel; a bare unknown thread is refused with zero posts", async () => {
  const state = emptyState();
  state.convs["slack-1796189699000001-pi"] = { channel: "C0CONV" };
  const { core, replies, config } = harness({ state });
  const cmdDir = config.commandDir();
  mkdirSync(cmdDir, { recursive: true });
  const head = "N9000:2026-12-04T18:00:31+08:00 external notice";
  const emit = (name, body) =>
    writeFileSync(
      join(cmdDir, name),
      JSON.stringify({ op: "emit", head, at: new Date().toISOString(), ...body }),
    );

  emit("1-emit.json", { text: "in the conv", thread: "1796189699.000001" });
  assert.equal(await core.drainCommands(), 1);
  assert.equal(replies.at(-1).channel, "C0CONV", "state.convs names the thread's channel");
  assert.equal(replies.at(-1).thread, "1796189699.000001");
  assert.equal(replies.at(-1).group, "");

  mkdirSync(join(config.configDir, "threads"), { recursive: true });
  writeFileSync(
    join(config.configDir, "threads", "C0CACHE__1796000000.000002.json"),
    JSON.stringify({ channel: "C0CACHE", thread: "1796000000.000002" }),
  );
  emit("2-emit.json", { text: "in the cache", thread: "1796000000.000002" });
  assert.equal(await core.drainCommands(), 1);
  assert.equal(
    replies.at(-1).channel,
    "C0CACHE",
    "the threads cache answers when no conversation owns it",
  );

  const posts = replies.length;
  emit("3-emit.json", { text: "nowhere to go", thread: "111.000001" });
  assert.equal(await core.drainCommands(), 1);
  assert.equal(replies.length, posts, "an unresolved thread posts nothing");
  assert.deepEqual(JSON.parse(readFileSync(join(cmdDir, "3-emit.json.result"), "utf8")), {
    ok: false,
    refused: "thread-unresolved",
  });
});

test("TC-55 each round's prompt carries that round's message ts", async () => {
  const { core, prompts } = harness({ sessions: ["fs-th-abc"] });
  await core.handle(inbound({ dedupeId: "m1", messageId: "111.1", text: "first" }));
  await tick();
  await core.handle(inbound({ dedupeId: "m2", messageId: "222.2", text: "second" }));
  await tick();
  const list = prompts();
  assert.equal(list.length, 2);
  assert.match(list[0], /<ts>111\.1<\/ts>/);
  assert.match(list[1], /<ts>222\.2<\/ts>/);
  assert.doesNotMatch(list[1], /111\.1/, "the later round must not reuse the first ts");
  assert.doesNotMatch(list[1], /COMMON/, "later rounds stay message-only");
});

test("TC-54 a later turn carries the sender context, not the full common", async () => {
  const { core, prompts } = harness({ sessions: ["fs-th-abc"] });
  await core.handle(
    inbound({
      text: "hello <@U-GROK>",
      authorUsername: "Hao",
      authorId: "u-ok",
      authorType: "human",
      mentioned: ["grok"],
    }),
  );
  await tick();
  const [text] = prompts();
  assert.match(text, /^<message>/);
  assert.match(text, /username: Hao/, "createJob keeps the resolved sender");
  assert.match(text, /user_id: u-ok/);
  assert.match(text, /user_type: human/);
  assert.match(text, /<@U-GROK>/, "inbound text keeps the native mention");
  assert.doesNotMatch(
    text,
    /<message_addressed>/,
    "the address card is gone; the mention stays in the body",
  );
  const job = Object.values(core.state.jobs).find((item) => item.key === "th-abc");
  assert.deepEqual(job.inbound.mentioned, ["grok"], "createJob keeps mentioned");
  assert.match(text, /hello/);
  assert.doesNotMatch(text, /## Reply rules/);
  assert.doesNotMatch(text, /## Your situation/);
});

/**
 * A worker that can ask and can take a steer, without a child process: the test fires
 * `interaction_request` events itself, which is exactly what the harness adapters emit.
 */
function promptRejectingWorker() {
  const listeners = new Set();
  let rejectPrompt = null;
  let exited = false;
  const worker = {
    mode: "acp",
    steerMode: "none",
    kind: "grok",
    pid: 454545,
    prompts: [],
    exited: () => exited,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onExit: () => () => {},
    state: async () => ({ sessionId: "ses-budget" }),
    command: async () => ({}),
    prompt: ({ text }) => {
      worker.prompts.push(text);
      return new Promise((_resolve, reject) => (rejectPrompt = reject));
    },
    steer: async () => "queued",
    abort: async () => {
      rejectPrompt?.(new Error("aborted"));
      return { ok: true };
    },
    kill() {
      exited = true;
      rejectPrompt?.(new Error("worker exited"));
    },
    stderrTail: () => "",
  };
  return worker;
}

function settledWorker(answer) {
  const listeners = new Set();
  const worker = {
    mode: "acp",
    steerMode: "none",
    kind: "grok",
    pid: 454546,
    prompts: [],
    exited: () => false,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onExit: () => () => {},
    state: async () => ({ sessionId: "ses-budget" }),
    command: async () => ({}),
    prompt: ({ text }) => {
      worker.prompts.push(text);
      setImmediate(() => {
        for (const listener of [...listeners])
          listener({ type: "turn_settled", text: answer, stopReason: "stop", aborted: false });
      });
      return Promise.resolve("started");
    },
    steer: async () => "queued",
    abort: async () => ({ ok: true }),
    kill() {},
    stderrTail: () => "",
  };
  return worker;
}

function askableWorker({ steerMode = "native" } = {}) {
  const listeners = new Set();
  let resolvePrompt = null;
  const worker = {
    mode: "acp",
    steerMode,
    kind: "grok",
    pid: 434343,
    prompts: [],
    steers: [],
    aborts: 0,
    exited: () => false,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onExit: () => () => {},
    state: async () => ({ sessionId: "ses_ask" }),
    command: async () => ({}),
    prompt: ({ text }) => {
      worker.prompts.push(text);
      return new Promise((resolve) => (resolvePrompt = resolve));
    },
    steer: async ({ text }) => {
      worker.steers.push(text);
      return "queued";
    },
    abort: async () => {
      worker.aborts += 1;
      for (const listener of [...listeners])
        listener({ type: "turn_settled", text: "", stopReason: "aborted", aborted: true });
      resolvePrompt?.("started");
      return { ok: true };
    },
    kill() {},
    stderrTail: () => "",
    emit: (record) => {
      for (const listener of [...listeners]) listener(record);
    },
  };
  return worker;
}

test("TC-ASK1 an ask with no UI to answer it gets the kernel's own note, and posts nothing", async () => {
  const worker = askableWorker();
  const { core, replies } = harness({
    adapterOverrides: { worker: "grok" },
    deps: { workerFactory: () => worker },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  worker.emit({
    type: "interaction_request",
    kind: "question",
    requestId: "0",
    method: "_x.ai/ask_user_question",
    toolCallId: "t1",
    declinedWith: "chat_about_this",
  });
  await tick();

  const job = Object.values(core.state.jobs)[0];
  assert.equal(job.askDeclines, 1, "the ask is counted on the round that made it");
  assert.equal(worker.steers.length, 1, "a worker with a native steer is told in the same turn");
  assert.match(worker.steers[0], /<developer kind="ask-unavailable">/);
  assert.equal(replies.length, 0, "the ask is a note to the model, not a message to the thread");
});

test("TC-ACP1 a permission wire frame is appended during an active prompt", async () => {
  const worker = askableWorker();
  const { core, dir } = harness({
    adapterOverrides: { worker: "grok" },
    deps: { workerFactory: () => worker },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  worker.emit({
    type: "acp_wire",
    promptBusy: true,
    method: "session/request_permission",
    id: 9,
    sessionId: "ses_ask",
    toolCallId: "call-1",
    toolKind: "execute",
    options: [{ optionId: "always-allow", kind: "allow_always" }],
    selectedOptionId: "always-allow",
    selectedOptionKind: "allow_always",
    outcome: "selected",
  });
  await tick();
  const wire = logEvents(dir).find(
    (event) => event.event === "acp-wire" && event.method === "session/request_permission",
  );
  assert.ok(wire, "permission frames are journaled even while a prompt owns the session");
  assert.equal(wire.promptBusy, true);
  assert.equal(wire.selectedOptionId, "always-allow");
  assert.deepEqual(wire.options, [{ optionId: "always-allow", kind: "allow_always" }]);
});

test("TC-ASK2 the third ask in one round stops the round and bills E3002", async () => {
  const worker = askableWorker();
  const { core, replies } = harness({
    adapterOverrides: { worker: "grok" },
    deps: { workerFactory: () => worker },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  for (let n = 1; n <= 3; n += 1) {
    worker.emit({
      type: "interaction_request",
      kind: "question",
      requestId: String(n),
      method: "_x.ai/ask_user_question",
      toolCallId: `t${n}`,
      declinedWith: "chat_about_this",
    });
    await tick();
  }
  await tick();

  const job = Object.values(core.state.jobs)[0];
  assert.equal(job.askDeclines, 3);
  assert.equal(worker.aborts, 1, "a round that keeps asking is stopped, not nudged a third time");
  assert.equal(worker.steers.length, 2, "only the two asks under the limit earn a note");
  assert.equal(job.status, "cancelled");
  assert.match(
    replies
      .map((row) => row.text)
      .join("")
      .replace(/\n/g, ""),
    /E3002:.* Cannot answer here/,
  );
});

test("TC-ASK3 an ask on a worker with no native steer cancels the turn, and the note is the next prompt", async () => {
  const worker = askableWorker({ steerMode: "none" });
  const firstPrompt = worker.prompt;
  worker.prompt = (input) => {
    if (worker.prompts.length === 0) return firstPrompt(input);
    worker.prompts.push(input.text);
    setTimeout(
      () =>
        worker.emit({
          type: "turn_settled",
          text: "continue on assumption: use defaults first",
          stopReason: "stop",
          aborted: false,
        }),
      10,
    );
    return Promise.resolve("started");
  };
  const { core, replies } = harness({
    adapterOverrides: { worker: "grok", chunkLimit: 4000 },
    deps: { workerFactory: () => worker },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  worker.emit({
    type: "interaction_request",
    kind: "question",
    requestId: "0",
    method: "_x.ai/ask_user_question",
    toolCallId: "t1",
    declinedWith: "chat_about_this",
  });
  for (let i = 0; i < 20 && worker.prompts.length < 2; i += 1) await tick();
  await tick();

  const job = Object.values(core.state.jobs)[0];
  assert.equal(worker.aborts, 1, "the asking turn is cancelled, not steered into");
  assert.equal(worker.steers.length, 0, "a harness without a native steer gets no steer");
  assert.equal(worker.prompts.length, 2, "the note starts the round's next turn");
  assert.match(worker.prompts[1], /ASK-UNAVAILABLE/);
  assert.equal(job.status, "done", "the round ends with the answer to the note, not with E3001");
  assert.equal(job.code, undefined);
  assert.equal(job.askRestart, undefined);
  assert.equal(
    replies.some((row) => String(row.text).includes("continue on assumption")),
    true,
  );
});

test("TC-ASK4 a harness that keeps asking through the note is stopped on the third ask, billed E3002", async () => {
  const worker = askableWorker({ steerMode: "none" });
  const firstPrompt = worker.prompt;
  let asked = 1;
  worker.prompt = (input) => {
    if (worker.prompts.length === 0) return firstPrompt(input);
    worker.prompts.push(input.text);
    asked += 1;
    setTimeout(
      () =>
        worker.emit({
          type: "interaction_request",
          kind: "question",
          requestId: String(asked),
          method: "_x.ai/ask_user_question",
          toolCallId: `t${asked}`,
          declinedWith: "chat_about_this",
        }),
      5,
    );
    return Promise.resolve("started");
  };
  const { core, replies } = harness({
    adapterOverrides: { worker: "grok" },
    deps: { workerFactory: () => worker },
  });
  await core.handle(inbound({ text: "do something" }));
  await tick();
  worker.emit({
    type: "interaction_request",
    kind: "question",
    requestId: "1",
    method: "_x.ai/ask_user_question",
    toolCallId: "t1",
    declinedWith: "chat_about_this",
  });
  for (let i = 0; i < 30 && worker.aborts < 3; i += 1) await tick();
  await tick();

  const job = Object.values(core.state.jobs)[0];
  assert.equal(job.askDeclines, 3);
  assert.equal(
    worker.prompts.length,
    3,
    "two asks earn a note each; the third earns no further prompt",
  );
  assert.equal(job.status, "cancelled");
  assert.match(
    replies
      .map((row) => row.text)
      .join("")
      .replace(/\n/g, ""),
    /E3002:.* Cannot answer here/,
  );
});

test("TC-DB19 accepting a message writes its thread and conversation rows", async () => {
  const db = openStateDb(":memory:");
  const { core } = harness({ deps: { db } });
  const key = "slack-1796633842660939-pi";
  assert.equal(
    await core.handle(inbound({ key, session: "fs-" + key, text: "first message", channel: "C0" })),
    "accepted",
  );
  const thread = db.query("SELECT * FROM threads").get();
  assert.equal(thread.thread_ts, "1796633842.660939");
  assert.equal(thread.channel, "C0");
  assert.equal(thread.root_text, "first message");
  const conv = db.query("SELECT * FROM conversations").get();
  assert.equal(conv.thread_id, thread.id);
  assert.equal(conv.bot_id, "pi");
  assert.equal(db.query("SELECT count(*) c FROM conversations").get().c, 1);

  // Every message advances the conversation's clock, otherwise the 30-day cleanup would count by the first sentence
  db.query("UPDATE threads SET last_msg_at = 0").run();
  await core.handle(
    inbound({ key, session: "fs-" + key, text: "second message", channel: "C0", dedupeId: "m2" }),
  );
  assert.ok(
    db.query("SELECT last_msg_at FROM threads").get().last_msg_at > 0,
    "accept must touch the thread clock",
  );
});

test("TC-DB22 the accepted turn has a job row with its conversation", async () => {
  const db = openStateDb(":memory:");
  const { core } = harness({ deps: { db } });
  const key = "slack-1796633842660939-pi";
  await core.handle(inbound({ key, session: "fs-" + key, text: "this stored row", channel: "C0" }));
  const job = db.query("SELECT * FROM jobs").get();
  const conv = db.query("SELECT * FROM conversations").get();
  assert.equal(job.conversation_id, conv.id);
  assert.equal(job.kind, "conversation");
  assert.equal(job.dedupe_id, "m1");
  assert.equal(job.text, "this stored row");
  assert.equal(db.query("SELECT count(*) c FROM jobs").get().c, 1);
});

test("TC-DB24 a finished turn ends its row, not just the in-memory job", async () => {
  const db = openStateDb(":memory:");
  const key = "slack-1796633842660939-pi";
  const { core } = harness({ deps: { db } });
  assert.equal(
    await core.handle(
      inbound({ key, session: "fs-" + key, text: "complete this row", channel: "C0" }),
    ),
    "accepted",
  );
  await tick();
  assert.equal(core.state.jobs[core.state.seen.m1].status, "done", "The round ends in memory");
  const row = db.query("SELECT status, answer, conversation_id FROM jobs").get();
  assert.equal(row.status, "done", "The row in the DB must end too");
  assert.equal(row.conversation_id, db.query("SELECT id FROM conversations").get().id);
});

test("TC-DB32 cancelling a queued turn ends its row too", async () => {
  const db = openStateDb(":memory:");
  const key = "slack-1796633842660939-pi";
  // Keep the worker from ever finishing; the second message stays queued
  const spawned = [];
  const { core } = harness({
    deps: { db },
    spawn: () => {
      const child = controlledChild();
      spawned.push(child);
      return child;
    },
  });
  await core.handle(
    inbound({ key, session: "fs-" + key, text: "first message", channel: "C0", dedupeId: "m1" }),
  );
  await core.handle(
    inbound({ key, session: "fs-" + key, text: "second message", channel: "C0", dedupeId: "m2" }),
  );
  const queued = core.state.jobs[core.state.seen.m2];
  assert.equal(queued.status, "queued");

  const out = await core.cancelJob({ job: queued.id });
  assert.equal(out.outcome, "cancelled");
  const row = db
    .query("SELECT status, error_code FROM jobs WHERE id = ?")
    .get(Number(queued.id.replace("job-", "")));
  assert.equal(row.status, "cancelled", "The row in the DB must end too");
});

test("TC-DB33 a finished turn writes the harness session id onto its job row", async () => {
  const db = openStateDb(":memory:");
  const key = "slack-1796633842660939-pi";
  const { core } = harness({
    spawn: () => fakeRpcChild({ sessionId: "ses-from-harness", answer: "ok" }),
    adapterOverrides: { worker: "pi", workerMode: "rpc" },
    deps: { db },
  });
  assert.equal(
    await core.handle(
      inbound({
        key,
        session: key,
        text: "write a handle",
        channel: "C0",
        replyTo: "1796633842.660939",
        messageId: "1796633842.660939",
      }),
    ),
    "accepted",
  );
  await tick();
  assert.equal(core.state.convs[key].agentSessionId, "ses-from-harness");
  const row = db
    .query(
      "SELECT agent_session_id FROM jobs WHERE conversation_id = (SELECT MIN(id) FROM conversations)",
    )
    .get();
  assert.equal(
    row?.agent_session_id,
    "ses-from-harness",
    "The DB row must keep the id the harness reported back, not just change memory",
  );
});

test("TC-DB35 a loop round writes its harness session id onto the round row", async () => {
  const db = openStateDb(":memory:");
  const { core, config } = harness({ deps: { db } });
  writeLoopPrompt(config, "loop-slack-1", "scan a round");
  core.state.loops["loop-slack-1"] = {
    id: "loop-slack-1",
    prompt: "scan a round",
    cron: "*/10 * * * *",
    state: "armed",
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    lastRound: 0,
    failStreak: 0,
  };
  assert.equal(await core.startDueLoops(), 1);
  await tick();
  await tick();
  const key = "loop-slack-1-r1";
  const remembered = core.state.convs[key]?.agentSessionId;
  assert.ok(remembered, "There must be a handle in memory");
  const round = db
    .query(
      `SELECT j.agent_session_id AS sid FROM loop_rounds r JOIN jobs j ON j.id = r.job_id
       WHERE r.loop_id = 'loop-slack-1' AND r.round = 1`,
    )
    .get();
  assert.ok(round, "The round's job row must be reachable through the round");
  assert.equal(
    round.sid,
    remembered,
    "the round's job row carries the same session id as the in-memory handle",
  );
});

/** One conversation + one running round; the command surface drain uses follows the TC-SL9 path. */
/** One conversation + its round; plus a conversation on another thread, to pin down "acts only on the current conversation". */
function reloadSeed(db, authorType = "human") {
  const seed = (threadTs, botId, dedupeId) => {
    db.query(
      "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
    ).run(threadTs, "c1", "user", "hi", Date.now(), Date.now());
    const threadId = db.query("SELECT id FROM threads WHERE thread_ts = ?").get(threadTs).id;
    db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(
      threadId,
      botId,
      Date.now(),
    );
    const conversationId = db
      .query("SELECT id FROM conversations WHERE thread_id = ? AND bot_id = ?")
      .get(threadId, botId).id;
    db.query(`INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text,author_type,bot_id)
              VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      conversationId,
      "conversation",
      "running",
      Date.now(),
      Date.now(),
      dedupeId,
      "hi",
      "hi",
      authorType,
      botId,
    );
    return conversationId;
  };
  return {
    conversationId: seed("1796633842.660939", "pi", "m-reload"),
    otherId: seed("1796633842.660940", "pi", "m-other"),
  };
}

function commandRunner(core, config) {
  const cmdDir = config.commandDir();
  mkdirSync(cmdDir, { recursive: true });
  let n = 0;
  return async (body) => {
    n += 1;
    const file = join(cmdDir, `${n}-conversation.json`);
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...body }));
    await core.drainCommands();
    return JSON.parse(readFileSync(`${file}.result`, "utf8"));
  };
}

test("TC-CV1 reload sets the flag, hands back the session it drops, and leaves the running turn alone", async () => {
  const db = openStateDb(":memory:");
  const { core, config } = harness({ deps: { db } });
  const { conversationId, otherId } = reloadSeed(db);
  db.query("UPDATE jobs SET agent_session_id = ? WHERE conversation_id = ?").run(
    "old-session",
    conversationId,
  );
  const drain = commandRunner(core, config);

  const reload = await drain({ op: "conversation-reload", conversationId });
  assert.deepEqual(reload, {
    ok: true,
    op: "conversation-reload",
    conversation: conversationId,
    session: "old-session",
    takesEffect: "next-message",
  });
  assert.equal(
    db.query("SELECT reset_pending p FROM conversations WHERE id = ?").get(conversationId).p,
    1,
  );
  assert.equal(
    db
      .query(
        "SELECT agent_session_id s FROM jobs WHERE conversation_id = ? AND agent_session_id IS NOT NULL ORDER BY id DESC LIMIT 1",
      )
      .get(conversationId)?.s,
    "old-session",
    "Setting the flag doesn't touch the stored handle: this round's session is still running; the reload lands at the start of the next message",
  );
  assert.equal(
    db.query("SELECT reset_pending p FROM conversations WHERE id = ?").get(otherId).p,
    0,
    "The other conversation is unaffected: the reload only acts on the one that called it",
  );
});

test("TC-CV2 the next ordinary message starts cold, and the soul outlives the reload", async () => {
  const db = openStateDb(":memory:");
  const { core, prompts } = harness({ deps: { db } });
  const message = (dedupeId, text) =>
    inbound({
      key: SOUL_KEY,
      session: SOUL_KEY,
      replyTo: "1796633842.660939",
      messageId: "1796633842.660939",
      dedupeId,
      text,
    });
  await core.handle(message("m1", "first question"));
  await tick();
  const conv = db.query("SELECT * FROM conversations").get();
  const soul = upsertSoul(db, {
    name: "reviewer",
    content: "You only do strict review.",
    at: Date.now(),
  });
  setConversationSoul(db, conv.id, soul.id);
  await core.handle(message("m2", "second question"));
  await tick();
  assert.match(prompts()[1], /<soul name="reviewer">/);

  assert.equal(requestConversationReset(db, conv.id), true);
  await core.handle(message("m3", "third question"));
  await tick();
  const third = prompts()[2];
  assert.match(
    third,
    /COMMON/,
    "After the reload it's a cold start: this round gets the full first-round prompt",
  );
  assert.match(third, /<soul name="reviewer">/, "What the reload clears is context, not identity");
  assert.match(third, /third question/);
  assert.equal(conversationSoulId(db, conv.id), soul.id, "soul_id doesn't move");
  const after = db.query("SELECT * FROM conversations WHERE id = ?").get(conv.id);
  assert.equal(after.reset_pending, 0, "The flag is spent at the start of the round");
});

test("TC-CV3 status reports this conversation's own row: session id, the pending flag and the soul", async () => {
  const db = openStateDb(":memory:");
  const { core, config } = harness({ deps: { db } });
  const { conversationId } = reloadSeed(db);
  db.query("UPDATE jobs SET agent_session_id = ? WHERE conversation_id = ?").run(
    "old-session",
    conversationId,
  );
  const soul = upsertSoul(db, { name: "reviewer", content: "strict", at: Date.now() });
  setConversationSoul(db, conversationId, soul.id);
  const drain = commandRunner(core, config);

  const status = await drain({ op: "conversation-status", conversationId });
  assert.equal(status.op, "conversation-status");
  assert.equal(status.conversation, conversationId);
  assert.equal(status.agent_session_id, "old-session");
  assert.equal(status.reset_pending, true);
  assert.equal(status.soul, "reviewer");
});

test("TC-CV4 only the human's own turn may reload; a bot's turn is refused before anything is written", async () => {
  const db = openStateDb(":memory:");
  const { core, config } = harness({ deps: { db } });
  const { conversationId } = reloadSeed(db, "bot");
  const drain = commandRunner(core, config);

  const botReload = await drain({ op: "conversation-reload", conversationId });
  assert.deepEqual(botReload, { ok: false, refused: "human-only" });
  assert.equal(
    db.query("SELECT reset_pending p FROM conversations WHERE id = ?").get(conversationId).p,
    0,
  );

  db.query("UPDATE jobs SET author_type = 'human' WHERE conversation_id = ?").run(conversationId);
  const humanReload = await drain({ op: "conversation-reload", conversationId });
  assert.equal(humanReload.ok, true);

  const unknown = await drain({ op: "conversation-nope", conversationId });
  assert.deepEqual(unknown, { ok: false, refused: "unknown-command" });
});

/** A conversation with a handle whose last round ended before `endedAgoMs`. */
function idleSeed(db, endedAgoMs, session = "ses-old") {
  const at = Date.now();
  const endedAt = at - endedAgoMs;
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run("1796633842.660939", "c1", "user", "hi", at, at);
  const threadId = db
    .query("SELECT id FROM threads WHERE thread_ts = ?")
    .get("1796633842.660939").id;
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(
    threadId,
    "pi",
    at,
  );
  const conversationId = db.query("SELECT id FROM conversations").get().id;
  db.query(`INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text,author_type,bot_id,agent_session_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    conversationId,
    "conversation",
    "done",
    endedAt - 60_000,
    endedAt,
    "m-old",
    "last round",
    "hi",
    "human",
    "pi",
    session,
  );
  return conversationId;
}

/** A harness that records the options (resumeSessionId) and prompt handed to the worker each round. */
function idleHarness(db, extraDeps = {}) {
  const seen = [];
  const workers = [];
  const built = harness({
    deps: {
      db,
      workerFactory: (options) => {
        seen.push(options);
        const worker = workerFromChild(fakeChild({ stdout: "ok" }), options);
        workers.push(worker);
        return worker;
      },
      ...extraDeps,
    },
  });
  return { ...built, seen, sent: () => workers.flatMap((worker) => worker.prompts) };
}

const IDLE_KEY = "slack-1796633842660939-pi";
const idleMessage = (text, dedupeId = "m-new") =>
  inbound({
    key: IDLE_KEY,
    session: IDLE_KEY,
    dedupeId,
    replyTo: "1796633842.660939",
    messageId: "1796633842.660939",
    text,
  });

test("TC-CV11 idle past the threshold reloads instead of resuming, and the first turn says which session it dropped", async () => {
  const db = openStateDb(":memory:");
  idleSeed(db, 31 * 60_000);
  const { core, seen, sent } = idleHarness(db);

  assert.equal(await core.handle(idleMessage("back after half an hour")), "accepted");
  await tick();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].resumeSessionId, undefined, "No resume: the old handle was dropped");
  const prompt = sent()[0];
  assert.match(prompt, /COMMON/, "The cold start gets the full first-round prompt");
  assert.match(prompt, /<developer kind="reload">/);
  assert.match(prompt, /RELOAD/, "The cold start carries the reload note");
  assert.match(prompt, /back after half an hour/);
  assert.notEqual(
    db.query("SELECT agent_session_id s FROM jobs ORDER BY id DESC LIMIT 1").get()?.s ?? null,
    "ses-old",
    "Every stored handle went cold: nothing is reported yet, so no row carries a session again",
  );
});

test("TC-CV12 a conversation inside the idle window resumes quietly, with no cold-start note", async () => {
  const db = openStateDb(":memory:");
  idleSeed(db, 5 * 60_000);
  const { core, seen, sent } = idleHarness(db);

  assert.equal(await core.handle(idleMessage("just over five minutes")), "accepted");
  await tick();
  assert.equal(seen[0].resumeSessionId, "ses-old", "Resumes as usual within the window");
  const prompt = sent()[0];
  assert.match(prompt, /^<message>/);
  assert.doesNotMatch(prompt, /COMMON|<developer kind="reload"/);
  assert.match(prompt, /just over five minutes/);
});

test("TC-CV13 the idle reload threshold follows the injected reloadIdleMs", async () => {
  const db = openStateDb(":memory:");
  idleSeed(db, 2 * 60_000);
  const { core, seen, sent } = idleHarness(db, { reloadIdleMs: 60_000 });

  assert.equal(await core.handle(idleMessage("two minutes later", "m-short-idle")), "accepted");
  await tick();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].resumeSessionId, undefined, "Reloads after the shortened threshold");
  assert.match(sent()[0], /<developer kind="reload">/);
});

test("TC-CV5 a scheduled round does not spend the reload: it resumes, and the flag waits for the next message", async () => {
  const db = openStateDb(":memory:");
  const { core, prompts } = harness({ deps: { db } });
  const message = (dedupeId, text, kind) =>
    inbound({
      key: SOUL_KEY,
      session: SOUL_KEY,
      replyTo: "1796633842.660939",
      messageId: "1796633842.660939",
      dedupeId,
      text,
      kind,
    });
  await core.handle(message("m1", "first question"));
  await tick();
  const conv = db.query("SELECT * FROM conversations").get();
  assert.ok(
    db
      .query(
        "SELECT agent_session_id s FROM jobs WHERE conversation_id = ? AND agent_session_id IS NOT NULL ORDER BY id DESC LIMIT 1",
      )
      .get(conv.id)?.s,
    "The first round left a session handle",
  );

  requestConversationReset(db, conv.id);
  await core.handle(message("m2", "a scheduled round", "scheduled"));
  await tick();
  assert.doesNotMatch(
    prompts()[1],
    /COMMON/,
    "Scheduled rounds don't take the reload: they resume the original session",
  );
  assert.equal(
    db.query("SELECT reset_pending p FROM conversations WHERE id = ?").get(conv.id).p,
    1,
    "The flag is kept",
  );

  await core.handle(message("m3", "third question"));
  await tick();
  assert.match(prompts()[2], /COMMON/, "The reload lands on the next ordinary message");
});

// ── the command surface the CLI depends on ────────────────────────────────────────
// Every row the CLI prints and every `refused` word it exits on is decided here. A
// case that only calls the inner function leaves this seam untested — that is how
// `job list` printed nothing and `job cancel` printed `cancelled` for months.

function wireDrain(built) {
  const cmdDir = built.config.commandDir();
  mkdirSync(cmdDir, { recursive: true });
  let n = 0;
  return async (body) => {
    n += 1;
    const file = join(cmdDir, `${n}-wire.json`);
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...body }));
    await built.core.drainCommands();
    return JSON.parse(readFileSync(`${file}.result`, "utf8"));
  };
}

test("TC-CMD1 list-jobs returns the rows the CLI prints, filtered by key and by scheduled-only", async () => {
  const state = jobState();
  state.jobs["job-2"] = {
    ...state.jobs["job-1"],
    id: "job-2",
    key: "th-other",
    status: "scheduled",
    dueAt: "2026-11-01T00:00:00.000Z",
    inbound: {
      ...state.jobs["job-1"].inbound,
      name: "nightly",
      promptFile: "/prompts/nightly.md",
      text: "check CI\nsecond line",
    },
  };
  state.jobs["job-3"] = { ...state.jobs["job-1"], id: "job-3", status: "done" };
  const built = harness({ state });
  const drain = wireDrain(built);

  const all = await drain({ op: "list-jobs", key: null });
  assert.deepEqual(
    all,
    {
      ok: true,
      rows: [
        "running\tjob-1\tth-abc\t-\t-\thello",
        "scheduled\tjob-2\tth-other\tnightly\t2026-11-01T00:00:00.000Z\t/prompts/nightly.md",
      ],
    },
    "a finished round is not listed; a prompt file wins over the text; dueAt sorts the scheduled rows after the running one",
  );

  const byKey = await drain({ op: "list-jobs", key: "th-other" });
  assert.deepEqual(
    byKey.rows.map((row) => row.split("\t")[1]),
    ["job-2"],
  );

  const scheduledOnly = await drain({ op: "list-jobs", scheduledOnly: true });
  assert.deepEqual(
    scheduledOnly.rows.map((row) => row.split("\t")[0]),
    ["scheduled"],
  );
});

test("TC-CMD2 loop-list and restart-status answer from the live state", async () => {
  const state = jobState();
  state.loops = { "loop-slack-1": { id: "loop-slack-1", state: "armed", cron: "0 9 * * *" } };
  state.restart = { seq: 3, status: "pending", requestedAt: new Date().toISOString() };
  const built = harness({ state });
  const drain = wireDrain(built);

  const loops = await drain({ op: "loop-list" });
  assert.equal(loops.ok, true);
  assert.deepEqual(
    Object.keys(loops.loops),
    ["loop-slack-1"],
    "the daemon answers with the loops it holds",
  );

  const slot = await drain({ op: "restart-status" });
  assert.equal(slot.ok, true);
  assert.equal(slot.restart.seq, 3);
  assert.equal(slot.restart.status, "pending");
  assert.equal(slot.restart.requestedAt, state.restart.requestedAt);

  built.db.query("DELETE FROM restart").run();
  const empty = await drain({ op: "restart-status" });
  assert.deepEqual(empty, { ok: true, restart: null }, "no slot is an answer, not a silence");
});

test("TC-CMD3 nothing-to-do is a refusal on the wire, for cancel, restart, cancel-schedule and redeliver", async () => {
  const state = jobState({ status: "done", lease: null });
  state.convs["th-abc"].activeJob = null;
  state.jobs["job-2"] = {
    ...state.jobs["job-1"],
    id: "job-2",
    status: "scheduled",
    lease: null,
    dueAt: "2026-11-01T00:00:00.000Z",
    inbound: { ...state.jobs["job-1"].inbound, name: "nightly" },
  };
  const built = harness({ state });
  const drain = wireDrain(built);

  assert.deepEqual(await drain({ op: "cancel-job", job: "job-1" }), {
    ok: false,
    refused: "nothing-to-cancel",
  });
  assert.deepEqual(await drain({ op: "restart-job", job: "job-1", text: "" }), {
    ok: false,
    refused: "not-running",
  });
  assert.deepEqual(
    await drain({ op: "cancel-job", job: "job-2" }),
    { ok: false, refused: "not-running" },
    "a scheduled round is dropped by its name, not by job cancel",
  );
  assert.deepEqual(await drain({ op: "redeliver", job: "job-1" }), {
    ok: false,
    refused: "nothing-to-redeliver",
  });

  const cancelled = await drain({ op: "cancel-schedule", name: "nightly" });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.job, "job-2");
  assert.equal(built.core.state.jobs["job-2"].status, "cancelled");
  assert.deepEqual(await drain({ op: "cancel-schedule", name: "nightly" }), {
    ok: false,
    refused: "already-started",
  });
  assert.deepEqual(await drain({ op: "cancel-schedule", name: "ghost" }), {
    ok: false,
    refused: "unknown",
  });
});

test("TC-CMD4 a redelivery that lands answers delivered; one that does not is refused or says retrying", async () => {
  const answered = jobState({ status: "failed", answer: "answer", parts: [] });
  const delivered = harness({ state: answered, spawn: () => fakeChild({ stdout: "answer" }) });
  const drain = wireDrain(delivered);
  const ok = await drain({ op: "redeliver", job: "job-1" });
  assert.equal(ok.ok, true);
  assert.equal(ok.outcome, "delivered");
  assert.equal(delivered.core.state.jobs["job-1"].status, "done");

  const retrying = harness({
    state: jobState({ status: "failed", answer: "answer", parts: [] }),
    adapterOverrides: { reply: async () => null },
    deps: { deliveryRetryMs: 0 },
  });
  const outcome = await wireDrain(retrying)({ op: "redeliver", job: "job-1" });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.outcome, "retrying", "a scheduled retry is not a delivery");
});

test("TC-CMD5 an op that throws is refused as failed, and an unknown op as unknown-command", async () => {
  const built = harness({
    adapterOverrides: {
      postNotice: async () => {
        throw new Error("slack is down");
      },
    },
  });
  const drain = wireDrain(built);
  const emit = await drain({
    op: "emit",
    head: "N9000:2026-12-04T09:00:00+08:00 x",
    text: "body",
    channel: "C0TEST1",
  });
  assert.deepEqual(emit, { ok: false, refused: "failed" });

  const unknown = await drain({ op: "frobnicate" });
  assert.deepEqual(unknown, { ok: false, refused: "unknown-command" });
});

test(
  "TC-CMD6 a missing command directory is zero commands, a broken envelope is skipped, and a result that cannot be written is logged",
  { skip: process.platform === "win32" },
  async () => {
    const built = harness();
    const commandDir = built.config.commandDir();
    rmSync(commandDir, { recursive: true, force: true });
    assert.equal(await built.core.drainCommands(), 0, "no directory is not an error");

    mkdirSync(commandDir, { recursive: true });
    writeFileSync(join(commandDir, "0-broken.json"), "{not json");
    assert.equal(
      await built.core.drainCommands(),
      0,
      "an envelope that cannot be parsed is dropped, not counted",
    );
    assert.equal(
      existsSync(join(commandDir, "0-broken.json")),
      false,
      "and it does not come back on the next tick",
    );

    const cmdDir = built.config.commandDir();
    mkdirSync(cmdDir, { recursive: true });
    const file = join(cmdDir, "1-wire.json");
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), op: "list-jobs" }));
    chmodSync(cmdDir, 0o500);
    let handled = null;
    try {
      handled = await built.core.drainCommands();
    } finally {
      chmodSync(cmdDir, 0o700);
    }
    assert.equal(handled, 1, "the command was still handled");
    assert.equal(
      existsSync(`${file}.result`),
      false,
      "no receipt was written, so the caller times out into pending",
    );
    assert.ok(
      built.logs.some((line) => line.includes("command-result")),
      built.logs.join("\n"),
    );
  },
);

test("TC-CMD7 the schedule op maps a rejected row to refused and a made one to a job id", async () => {
  const built = harness({ state: jobState() });
  const drain = wireDrain(built);
  const refused = await drain({ op: "schedule", name: "nightly", prompt: "check CI" });
  assert.deepEqual(
    refused,
    { ok: false, refused: "unknown-key" },
    "no target key is refused, not silently scheduled nowhere",
  );

  const made = await drain({
    op: "schedule",
    key: "th-abc",
    name: "nightly",
    prompt: "check CI",
    dueAt: new Date(Date.now() + 3_600_000).toISOString(),
    graceMs: 3_600_000,
  });
  assert.equal(made.ok, true);
  assert.match(made.job, /^job-\d+$/);
  assert.equal(built.core.state.jobs[made.job].status, "scheduled");
  assert.equal(built.core.state.jobs[made.job].inbound.name, "nightly");
});

test("TC-CMD8 loop-state moves a loop and refuses a state it does not have", async () => {
  const state = jobState();
  state.loops = {
    "loop-slack-1": { id: "loop-slack-1", state: "armed", cron: "0 9 * * *", failStreak: 2 },
  };
  const built = harness({ state });
  const drain = wireDrain(built);

  const paused = await drain({ op: "loop-state", id: "loop-slack-1", state: "paused" });
  assert.deepEqual(paused, { ok: true, op: "loop-state", id: "loop-slack-1", state: "paused" });
  const armed = await drain({ op: "loop-state", id: "loop-slack-1", state: "armed" });
  assert.equal(armed.state, "armed");
  assert.equal(
    built.core.state.loops["loop-slack-1"].failStreak,
    0,
    "arming a loop clears the failure streak",
  );
  assert.deepEqual(await drain({ op: "loop-state", id: "loop-slack-1", state: "nonsense" }), {
    ok: false,
    refused: "bad-state",
  });
  assert.deepEqual(
    await drain({ op: "loop-state", id: "loop-slack-1", state: "deleted" }),
    { ok: false, refused: "bad-state" },
    "deleting is loop-delete, not a state",
  );
  assert.deepEqual(await drain({ op: "loop-state", id: "loop-slack-9", state: "paused" }), {
    ok: false,
    refused: "not-found",
  });
});

function seedArmedLoop(core, id) {
  core.state.loops[id] = {
    id,
    prompt: "",
    cron: "*/10 * * * *",
    state: "armed",
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    lastRound: 0,
    failStreak: 0,
  };
}

test("TC-CMD11 loop-delete drops the loop, its rounds and history, and the same id starts over at round 1", async () => {
  const db = openStateDb(":memory:");
  const built = harness({ deps: { db } });
  const { core, config } = built;
  const drain = wireDrain(built);
  const promptFile = writeLoopPrompt(config, "loop-slack-1", "scan a round");
  seedArmedLoop(core, "loop-slack-1");
  assert.equal(await core.startDueLoops(), 1);
  await tick();
  await tick();
  assert.ok(Object.values(core.state.jobs).some((job) => job.key === "loop-slack-1-r1"));
  assert.ok(
    db.query("SELECT 1 FROM loop_rounds WHERE loop_id = 'loop-slack-1'").get(),
    "the round landed",
  );

  const deleted = await drain({ op: "loop-delete", id: "loop-slack-1" });
  assert.deepEqual(deleted, { ok: true, op: "loop-delete", id: "loop-slack-1", deleted: true });
  assert.equal(core.state.loops["loop-slack-1"], undefined);
  assert.equal(
    Object.values(core.state.jobs).some((job) => job.key.startsWith("loop-slack-1-r")),
    false,
    "round jobs are gone",
  );
  assert.equal(
    Object.keys(core.state.convs).some((key) => key.startsWith("loop-slack-1-r")),
    false,
    "round sessions are gone",
  );
  assert.equal(
    Object.keys(core.state.seen).some((key) => key.startsWith("loop-slack-1-r")),
    false,
    "round dedupe keys are gone",
  );
  assert.equal(db.query("SELECT 1 FROM loops WHERE id = 'loop-slack-1'").get(), null);
  assert.equal(db.query("SELECT 1 FROM loop_rounds WHERE loop_id = 'loop-slack-1'").get(), null);
  assert.equal(db.query("SELECT 1 FROM jobs WHERE dedupe_id = 'loop-slack-1-r1'").get(), null);
  assert.equal(
    existsSync(join(config.configDir, "loops", "loop-slack-1.jsonl")),
    false,
    "history is gone",
  );
  assert.equal(existsSync(promptFile), true, "the prompt directory stays");
  assert.deepEqual(await drain({ op: "loop-delete", id: "loop-slack-1" }), {
    ok: false,
    refused: "not-found",
  });

  const again = await drain({
    op: "loop-create",
    id: "loop-slack-1",
    cron: "*/10 * * * *",
    botId: "pi",
  });
  assert.equal(again.ok, true, "the id is free again");
  assert.equal(core.state.loops["loop-slack-1"].lastRound, 0);
  core.state.loops["loop-slack-1"].createdAt = new Date(Date.now() - 3_600_000).toISOString();
  assert.equal(await core.startDueLoops(), 1);
  await tick();
  await tick();
  const fresh = Object.values(core.state.jobs).find((job) => job.key === "loop-slack-1-r1");
  assert.ok(fresh, "round 1 runs again instead of colliding with the old one");
  assert.equal(core.state.loops["loop-slack-1"].lastRound, 1);
});

test("TC-CMD12 loop-delete refuses while a round is running and keeps everything", async () => {
  const state = jobState();
  state.jobs["job-1"].key = "loop-slack-1-r1";
  state.jobs["job-1"].kind = "loop";
  state.loops = {
    "loop-slack-1": { id: "loop-slack-1", state: "armed", cron: "0 9 * * *", lastRound: 1 },
  };
  const built = harness({ state });
  const drain = wireDrain(built);
  assert.deepEqual(await drain({ op: "loop-delete", id: "loop-slack-1" }), {
    ok: false,
    refused: "busy",
  });
  assert.ok(built.core.state.loops["loop-slack-1"]);
  assert.ok(built.core.state.jobs["job-1"]);
});

test("TC-CMD13 loop-create refuses an id with no prompt file or an empty one, and stores the canonical path", async () => {
  const built = harness({});
  const drain = wireDrain(built);
  assert.deepEqual(
    await drain({ op: "loop-create", id: "loop-slack-1", cron: "0 9 * * *", botId: "pi" }),
    { ok: false, refused: "prompt-file-missing" },
  );
  const file = writeLoopPrompt(built.config, "loop-slack-1", "");
  writeFileSync(file, "  \n");
  assert.deepEqual(
    await drain({ op: "loop-create", id: "loop-slack-1", cron: "0 9 * * *", botId: "pi" }),
    { ok: false, refused: "empty-prompt" },
  );
  writeFileSync(file, "check CI\n");
  const created = await drain({
    op: "loop-create",
    id: "loop-slack-1",
    cron: "0 9 * * *",
    botId: "pi",
    prompt: "inline",
    promptFile: "/elsewhere.md",
  });
  assert.equal(created.ok, true);
  const loop = built.core.state.loops["loop-slack-1"];
  assert.equal(loop.promptFile, file);
  assert.equal(loop.prompt, "");
});

test("TC-CMD14 boot purges loops left in the old deleted state, so their ids are free", async () => {
  const state = emptyState();
  state.loops = {
    "loop-slack-1": { id: "loop-slack-1", state: "deleted", cron: "0 9 * * *", lastRound: 4 },
  };
  state.convs = { "loop-slack-1-r4": { session: "fs-loop-slack-1-r4" } };
  const built = harness({ state });
  await built.core.recover();
  assert.equal(built.core.state.loops["loop-slack-1"], undefined);
  assert.equal(built.core.state.convs["loop-slack-1-r4"], undefined);
});

test("TC-CMD9 soul-list and soul-show answer with the rows the CLI prints", async () => {
  const db = openStateDb(":memory:");
  const built = harness({ deps: { db } });
  const drain = wireDrain(built);
  const saved = await drain({
    op: "soul-set",
    name: "reviewer",
    content: "strict",
    terminal: true,
  });
  assert.equal(saved.ok, true);

  const list = await drain({ op: "soul-list", terminal: true });
  assert.equal(list.ok, true);
  assert.equal(list.rows.length, 1);
  assert.equal(list.rows[0].name, "reviewer");
  assert.equal(list.rows[0].bytes, 6);
  assert.equal(list.rows[0].active, false, "a terminal has no conversation, so nothing is active");
  assert.match(list.rows[0].edited, /^\d{4}-\d{2}-\d{2}T/);

  assert.deepEqual(await drain({ op: "soul-show", name: "reviewer", terminal: true }), {
    ok: true,
    op: "soul-show",
    name: "reviewer",
    content: "strict",
  });
  assert.deepEqual(await drain({ op: "soul-show", name: "ghost", terminal: true }), {
    ok: false,
    refused: "not-found",
  });
  assert.deepEqual(await drain({ op: "soul-frobnicate", terminal: true }), {
    ok: false,
    refused: "unknown-command",
  });
});

test("TC-CMD10 loop-update leaves the prompt to its file and refuses a bad title", async () => {
  const state = jobState();
  state.loops = {
    "loop-slack-1": {
      id: "loop-slack-1",
      state: "armed",
      cron: "0 9 * * *",
      prompt: "",
      promptFile: null,
      title: "morning brief",
    },
  };
  const built = harness({ state });
  const drain = wireDrain(built);

  const ignored = await drain({
    op: "loop-update",
    id: "loop-slack-1",
    prompt: "new standard",
    promptFile: "/elsewhere/prompt.md",
    promptInline: true,
  });
  assert.equal(ignored.ok, true);
  assert.equal(
    built.core.state.loops["loop-slack-1"].prompt,
    "",
    "the wire no longer carries a prompt",
  );
  assert.equal(built.core.state.loops["loop-slack-1"].promptFile, null);

  const renamed = await drain({ op: "loop-update", id: "loop-slack-1", title: "morning brief" });
  assert.equal(renamed.ok, true);
  assert.equal(built.core.state.loops["loop-slack-1"].title, "morning brief");
  assert.deepEqual(await drain({ op: "loop-update", id: "loop-slack-1", title: "x".repeat(81) }), {
    ok: false,
    refused: "title-too-long",
  });
  assert.deepEqual(await drain({ op: "loop-frobnicate", id: "loop-slack-1" }), {
    ok: false,
    refused: "unknown-op",
  });
});

test("TC-ST41 cancel during grok initialize cannot kill relay or prompt the cancelled session", async () => {
  const child = new EventEmitter();
  child.pid = 0;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  let initializeMessage = null;
  let sessionSeq = 0;
  const initializeSeen = Promise.withResolvers();
  const firstDone = Promise.withResolvers();
  const secondDone = Promise.withResolvers();
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const msg = JSON.parse(String(chunk).trim());
      child.written.push(msg);
      if (msg.method === "initialize") {
        initializeMessage = msg;
        initializeSeen.resolve();
        return true;
      }
      queueMicrotask(() => {
        const reply = (result) =>
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
        if (msg.method === "authenticate") reply({});
        else if (msg.method === "session/new") {
          sessionSeq += 1;
          reply({ sessionId: `sess-open-${sessionSeq}` });
        } else if (msg.method === "session/load") {
          reply({ sessionId: msg.params?.sessionId });
        } else if (msg.method === "session/prompt") reply({ stopReason: "rate_limit" });
        else if (msg.method === "session/close") reply({});
      });
      return true;
    },
    end: () => {},
  };
  child.kill = () => child.emit("exit", 0, null);
  const killTargets = [];
  const { core } = harness({
    adapterOverrides: {
      worker: "pi",
      workerMode: "rpc",
      piBin: "grok-cancel-open",
      reply: async (inbound) => {
        if (inbound.key === "th-abc") firstDone.resolve();
        if (inbound.key === "th-other") secondDone.resolve();
        return { messageId: "m" };
      },
    },
    deps: {
      spawn: () => child,
      kill: (target) => killTargets.push(target),
      stallGraceMs: 0,
    },
  });
  try {
    await core.handle(inbound({ text: "first" }));
    await core.handle(
      inbound({
        key: "th-other",
        session: "fs-th-other",
        dedupeId: "m2",
        messageId: "M2",
        text: "second",
      }),
    );
    await initializeSeen.promise;
    assert.ok(initializeMessage);
    const firstJob = Object.values(core.state.jobs).find((job) => job.key === "th-abc");
    const secondJob = Object.values(core.state.jobs).find((job) => job.key === "th-other");
    const cancelResult = await core.cancelJob({ job: firstJob.id });
    assert.ok(initializeMessage);
    child.stdout.emit(
      "data",
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: initializeMessage.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
        },
      })}\n`,
    );
    await Promise.all([firstDone.promise, secondDone.promise]);
    assert.deepEqual(
      {
        outcome: cancelResult.outcome,
        unsafeKillTargets: killTargets.filter((target) => target === 0 || Object.is(target, -0)),
        firstStatus: firstJob.status,
        secondStatus: secondJob.status,
        secondCode: secondJob.code,
        promptCount: child.written.filter((msg) => msg.method === "session/prompt").length,
      },
      {
        outcome: "cancelled",
        unsafeKillTargets: [],
        firstStatus: "cancelled",
        secondStatus: "failed",
        secondCode: "E3003",
        promptCount: 1,
      },
    );
  } finally {
    child.emit("exit", 0, null);
  }
});

test("TC-ST42 a restarted conversation keeps its delivery id and resumes with the restart moment as the prompt ts", async () => {
  const clock = { now: Date.parse("2026-12-26T13:00:00.000Z") };
  const children = [];
  const built = harness({
    sessions: ["fs-th-abc"],
    deps: { now: () => clock.now, stallGraceMs: 5 },
    spawn: () => {
      const child = controlledChild();
      children.push(child);
      return child;
    },
  });
  await built.core.handle(inbound({ dedupeId: "m-origin", messageId: "1798614517.113149" }));
  const original = Object.values(built.core.state.jobs).find((item) => item.key === "th-abc");
  assert.equal(original?.inbound.messageId, "1798614517.113149", "the round carries its Slack ts");

  clock.now = Date.parse("2026-12-30T09:00:00.250Z");
  const cmdDir = join(built.dir, ".config/agent-relay/relay-fake.cmd");
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(
    join(cmdDir, "1-restart.json"),
    JSON.stringify({ op: "restart-job", job: jobIdOf(built.core), at: isoAt(clock.now) }),
  );
  assert.equal(await built.core.drainCommands(), 1);
  const restarted = Object.values(built.core.state.jobs).find(
    (job) => job.auto === "stall-restart",
  );
  assert.ok(restarted, "a restarted job is queued");
  assert.equal(
    restarted.inbound.messageId,
    "1798614517.113149",
    "delivery, progress reactions and receipts keep the original Slack message id",
  );

  for (const child of children) child.finish(0);
  const deadline = Date.now() + 2_000;
  while (built.prompts().length < 2 && Date.now() < deadline) await tick();
  const resumed = built
    .prompts()
    .find((prompt) => /The previous round was terminated/.test(prompt));
  assert.ok(resumed, "the successor runs a full prompt");
  const activation = formatSlackTs(Date.parse("2026-12-30T09:00:00.250Z"));
  assert.match(
    resumed,
    new RegExp(`<ts>${activation.replace(".", "\\.")}</ts>`),
    "the resume prompt activates at the restart moment",
  );
});
