#!/usr/bin/env bun
/**
 * What one conversation turn costs the main thread in state writes.
 *
 * Seeds a throwaway config dir with a state file of the production shape, drives one
 * turn through the real core and the real RPC child (`test/fixtures/rpc-e2e.mjs`), and
 * prints one machine-readable JSON line:
 *
 *   {"saves":…,"flushes":…,"blockedMs":…,"burstSpanMs":…,"bytes":…,"stateBytes":…,
 *    "p50FlushMs":…,"maxFlushMs":…,"turnMs":…,"seed":"…","status":"…"}
 *
 * `saves` is how many times the runtime asked for a write, `flushes` how many snapshots
 * actually reached the disk, `blockedMs` the main-thread time those snapshots took.
 *
 * `--delay <ms>` makes the fixture worker take that long before it answers, so the turn
 * spans several flush windows. `--warmup <n>` writes n snapshots before the turn starts
 * (a daemon that has been serving for hours is not a cold process); those writes are not
 * counted.
 *
 * Seed: `--seed <file>` or `$AGENT_RELAY_STATE_SEED` copies an existing state file;
 * without one the script generates the baseline shape (2107 jobs / 2183 convs /
 * 816 notices / 897 seen, ~4.2 MB compact). Nothing outside a temp dir is touched.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createCore } from "../src/kernel/core.mjs";
import { createStateStore } from "../src/infra/state/store.mjs";
import { emptyState } from "../src/infra/state/schema.mjs";
import { isoAt } from "../src/infra/shared/time.mjs";
import { e2eWorker } from "../test/fixtures/rpc-e2e.mjs";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const PLATFORM = "bench";
const SEED_SHAPE = { jobs: 2107, convs: 2183, notices: 816, seen: 897 };

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : null;
}

const FILLER = "a message body that is long enough to look like the ones the relay stores";
const ANSWER = "the answer this turn brings back";

function pad(text, length) {
  return text.repeat(Math.ceil(length / text.length)).slice(0, length);
}

function seedJob(i) {
  const at = isoAt(Date.UTC(2026, 10, 1) + i * 60_000);
  const key = `slack-${1_700_000_000 + i}-${i % 7 === 0 ? "grok" : "pi"}`;
  const text = pad(`${FILLER} #${i} `, 280);
  const job = {
    id: `job-${i}`,
    key,
    session: key,
    kind: "conversation",
    status: "done",
    createdAt: at,
    startedAt: at,
    updatedAt: at,
    elapsedMs: 4200 + (i % 900),
    instanceId: `inst-${i % 4}`,
    inbound: {
      key,
      session: key,
      dedupeId: `m-${i}`,
      text,
      rootText: pad(`${FILLER} #${i} `, 200),
      authorId: "U0BENCH",
      authorType: "human",
      channel: `C0BENCH${i % 9}`,
      messageId: `${1_700_000_000 + i}.000100`,
      botId: i % 7 === 0 ? "grok" : "pi",
    },
    parts: [{ i: 0, messageId: `${1_700_000_000 + i}.000200`, hash: `h${i}`, sentAt: at }],
    receipt: { messageId: `${1_700_000_000 + i}.000100`, cleared: true },
  };
  // A finished job keeps its raw answer tail and any steers that landed mid-round.
  if (i % 2 === 0) job.raw = pad(`answer tail ${i} ${FILLER} `, 840);
  if (i % 5 === 0) job.steers = [{ at, text: pad(`steer ${i} ${FILLER} `, 140) }, { at, text: pad(`steer ${i} again ${FILLER} `, 140) }];
  return job;
}

function seedState() {
  const state = emptyState();
  state.meta.noticeSeq = SEED_SHAPE.notices;
  for (let i = 0; i < SEED_SHAPE.jobs; i += 1) {
    const job = seedJob(i);
    state.jobs[job.id] = job;
    state.seen[job.inbound.dedupeId] = job.id;
  }
  for (let i = 0; i < SEED_SHAPE.convs; i += 1) {
    state.convs[`slack-${1_700_000_000 + i}-pi`] = {
      session: `slack-${1_700_000_000 + i}-pi`,
      rootText: `${FILLER} #${i}`,
      lastMsgTs: `${1_700_000_000 + i}.000100`,
      messageId: `${1_700_000_000 + i}.000100`,
      channel: `C0BENCH${i % 9}`,
      activeJob: null,
    };
  }
  for (let i = 0; i < SEED_SHAPE.notices; i += 1) {
    state.notices[`ntc-${i}`] = {
      id: `ntc-${i}`,
      platform: "slack",
      messageId: `${1_700_000_000 + i}.000300`,
      sentAt: isoAt(Date.UTC(2026, 10, 1) + i * 90_000),
      code: i % 2 ? "N3001" : "E5001",
      text: `E5001:${isoAt(Date.UTC(2026, 10, 1) + i * 90_000)} This turn was aborted`,
      prompt: "job-1 · look at the log, do not restart it",
    };
  }
  return state;
}

function makeConfig(dir) {
  const configDir = join(dir, ".config/agent-relay");
  for (const path of [configDir, join(configDir, "logs"), join(configDir, "prompts"), join(configDir, "uploads"), join(dir, "sessions")]) {
    mkdirSync(path, { recursive: true });
  }
  return {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(configDir, "logs"),
    sessionsDir: join(dir, "sessions"),
    promptsDir: join(SRC, "prompts"),
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    loopHistoryDir: join(configDir, "loops"),
    cli: "agent-relay",
    readEnv: () => ({}),
    envFile: (name) => join(configDir, name),
    stateFile: () => join(configDir, `relay-${PLATFORM}.json`),
    commandDir: () => join(configDir, `relay-${PLATFORM}.cmd`),
  };
}

function pct(values, q) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

const round = (value) => Math.round(value * 100) / 100;

const dir = mkdtempSync(join(tmpdir(), "relay-bench-"));
const config = makeConfig(dir);
const statePath = config.stateFile();
mkdirSync(config.commandDir(), { recursive: true });

const seedFile = arg("seed") ?? process.env.AGENT_RELAY_STATE_SEED ?? null;
let seed;
if (seedFile) {
  if (!existsSync(seedFile)) {
    process.stderr.write(`no such seed: ${seedFile}\n`);
    process.exit(2);
  }
  copyFileSync(seedFile, statePath);
  seed = "file";
} else {
  writeFileSync(statePath, JSON.stringify(seedState()));
  seed = "generated";
}

const events = [];
// The store this script builds is only used by the pre-coalescing tree, where core
// accepts `deps.store`. The coalescing tree ignores it and reports through
// `deps.onStateWrite` instead; both paths fill `events`.
const store = createStateStore({
  file: statePath,
  log: (level, ...parts) => process.stderr.write(`[${level}] ${parts.join(" ")}\n`),
  onWrite: (event) => events.push(event),
});
// Older stores have no `flush`/`stats` (every save is a synchronous snapshot); time the
// save itself so the same script can measure the pre-coalescing tree.
if (typeof store.stats !== "object") {
  const original = store.save;
  store.save = () => {
    const at = performance.now();
    original();
    const ms = performance.now() - at;
    events.push({ kind: "flush", at, ms, bytes: statSync(statePath).size });
  };
}

const replies = [];
const adapter = {
  name: PLATFORM,
  allowedUser: "U0BENCH",
  surface: "bench",
  chunkLimit: 4000,
  timeoutMs: 0,
  maxWorkers: 1,
  queueDepth: 1,
  worker: "pi",
  piBin: "bash",
  replyRules: "RULES",
  sessionFor: (key) => key,
  reply: async (inbound, text) => {
    replies.push({ key: inbound.key, text });
    return { messageId: `bench-${replies.length}` };
  },
  postNotice: async (text) => {
    replies.push({ key: "notice", text });
    return { messageId: `bench-notice-${replies.length}` };
  },
};

let core = null;
const startedAt = Date.now();
core = createCore({
  adapter,
  config,
  deps: {
    store,
    onStateWrite: (event) => events.push(event),
    workerFactory: e2eWorker({ answer: ANSWER, delayMs: Number(arg("delay") ?? 0) }),
    spawn,
    log: (level, ...parts) => {
      if (level === "error" || level === "warn") process.stderr.write(`[${level}] ${parts.join(" ")}\n`);
    },
  },
});

const warmup = Number(arg("warmup") ?? 0);
for (let i = 0; i < warmup; i += 1) {
  (core.save ?? store.save)();
  (core.flushState ?? (() => store.flush()))();
}
events.length = 0;

const key = `bench-${startedAt}`;
await core.handle({ key, session: key, dedupeId: `bench-${startedAt}`, authorId: "U0BENCH", text: "how did the last turn go?", channel: "C0BENCH" });

// Wait for the job to settle, then for the coalescing window to go quiet.
const deadline = Date.now() + 20_000;
let job = null;
let quietSince = Date.now();
let seenEvents = 0;
while (Date.now() < deadline) {
  job = Object.values(core.state.jobs).find((item) => item.key === key) ?? null;
  if (events.length !== seenEvents) {
    seenEvents = events.length;
    quietSince = Date.now();
  }
  const settled = job && !["queued", "running", "retrying", "scheduled"].includes(job.status);
  if (settled && Date.now() - quietSince > 400) break;
  await new Promise((resolve) => setTimeout(resolve, 5));
}

const writes = events.filter((event) => event.kind === "flush");
const saves = events.filter((event) => event.kind === "save").length || writes.length;
if (process.env.BENCH_VERBOSE) process.stderr.write(`flushes: ${writes.map((event) => event.ms.toFixed(2)).join(", ")}\n`);
const blockedMs = writes.reduce((sum, event) => sum + event.ms, 0);
const bytes = writes.reduce((sum, event) => sum + event.bytes, 0);
const times = events.map((event) => event.at);
const burstSpanMs = times.length ? Math.max(...times) - Math.min(...times) : 0;

const onDisk = JSON.parse(readFileSync(statePath, "utf8"));
const stored = Object.values(onDisk.jobs ?? {}).find((item) => item.key === key) ?? null;
const ok = Boolean(stored) && stored.status === "done" && replies.some((item) => item.key === key) && !replies.some((item) => String(item.text).startsWith("E"));

process.stdout.write(
  `${JSON.stringify({
    saves,
    flushes: writes.length,
    blockedMs: round(blockedMs),
    burstSpanMs: round(burstSpanMs),
    bytes,
    stateBytes: statSync(statePath).size,
    p50FlushMs: round(pct(writes.map((event) => event.ms), 0.5)),
    maxFlushMs: round(Math.max(0, ...writes.map((event) => event.ms))),
    turnMs: Date.now() - startedAt,
    seed,
    status: stored?.status ?? "missing",
    ok,
  })}\n`,
);

if (!ok) {
  process.stderr.write(`benchmark turn did not complete: ${JSON.stringify({ job: stored?.status ?? null, replies })}\n`);
  process.exit(1);
}
// The RPC child outlives the turn by design; this is a one-shot measurement.
process.exit(0);
