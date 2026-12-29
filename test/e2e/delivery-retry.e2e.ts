#!/usr/bin/env bun
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { createCore } = await import("../../src/wire.ts");
const { adapterSurface } = await import("../fixtures/adapter-surface.ts");
const { e2eWorker } = await import("../fixtures/rpc-e2e.ts");
const { isoAt } = await import("../../src/domain/shared/time.ts");
const { seedPromptTree } = await import("../fixtures/prompts-seed.ts");
const { wrapCoreWithState } = await import("../fixtures/db-state.ts");
const { openStateDb } = await import("../../src/infra/sqlite/db.ts");

const KEY = "slack-1796633842660939-pi";
const SESSION = KEY;

const dir = mkdtempSync(join(tmpdir(), "relay-e2e-delivery-"));
const configDir = join(dir, ".config/agent-relay");
const logDir = join(configDir, "logs");
const sessionsDir = join(dir, "sessions");
const promptsDir = join(dir, "prompts");
const userPromptsDir = join(configDir, "prompts");
for (const path of [
  configDir,
  logDir,
  sessionsDir,
  promptsDir,
  userPromptsDir,
  join(configDir, "uploads"),
])
  mkdirSync(path, { recursive: true });

seedPromptTree(promptsDir, {
  message: "CONV user={{text}}",
  identity: "COMMON {{surface}}",
  notice: "NOTICE id={{notice_id}}",
});
for (const [name, body] of [
  ["20-platform-e2e.md", "REPLY"],
  ["20-platform-e2e-nt.md", "REPLY"],
])
  writeFileSync(join(promptsDir, name), `${body}\n`);
const messagesDir = join(promptsDir, "messages");
mkdirSync(messagesDir, { recursive: true });
for (const [name, body] of [
  ["stall-notice.md", "Task: {{task}}\nJob: {{job}}\nLast progress: {{last_progress}}"],
  ["restart.md", "RESTART"],
  ["interrupt.md", "INTERRUPTED"],
  ["empty-prompt.md", "EMPTY {{prompts_dir}}"],
])
  writeFileSync(join(messagesDir, name), `${body}\n`);

const clock = { now: Date.parse("2026-11-13T10:00:00.000Z") };
const repliesPath = join(dir, "replies.jsonl");
const failuresPath = join(dir, "failures.jsonl");
let mode = "transient";

const adapter = {
  ...adapterSurface(),
  name: "e2e",
  chunkLimit: 4000,
  timeoutMs: 60_000,
  maxWorkers: 1,
  queueDepth: 1,
  worker: "pi",
  piBin: "bash",
  replyRules: "RULES",
  sessionFor: (key) => key ?? SESSION,
  reply: async (inbound, text) => {
    if (mode === "permanent")
      throw Object.assign(new Error("invalid_thread_ts"), {
        retryable: false,
        code: "invalid_thread_ts",
      });
    if (mode === "located") return null;
    if (mode === "outage") throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
    if (mode === "transient" && !existsSync(failuresPath)) {
      appendFileSync(failuresPath, `${JSON.stringify({ at: isoAt(Date.now()) })}\n`);
      return null;
    }
    appendFileSync(repliesPath, `${JSON.stringify({ key: inbound.key, text })}\n`);
    return { messageId: `reply-${Date.now()}` };
  },
  locateReply: async () => (mode === "located" ? "m-located" : null),
  postNotice: async (text) => {
    appendFileSync(repliesPath, `${JSON.stringify({ key: "notice", text })}\n`);
    return { messageId: `notice-${Date.now()}` };
  },
};

const config = {
  home: dir,
  cwd: dir,
  configDir,
  logDir,
  promptsDir,
  userPromptsDir,
  uploadsDir: join(configDir, "uploads"),
  cli: "agent-relay",
  readEnv: () => ({}),
  envFile: (name) => join(configDir, name),
  stateDb: () => join(configDir, "relay-e2e.db"),
  commandDir: () => join(configDir, "relay-fake.cmd"),
};

const commandDir = config.commandDir(adapter.name);
mkdirSync(commandDir, { recursive: true });

const db = openStateDb(config.stateDb());
const rawCore = createCore({
  adapter,
  config,
  deps: {
    db,
    workerFactory: e2eWorker({ answer: "answer body" }),
    deliveryRetryMs: 0,
    now: () => clock.now,
    log: (level, ...parts) => {
      if (level === "error") process.stderr.write(`[${level}] ${parts.join(" ")}\n`);
    },
    spawn: (bin, args, options) => spawn(bin, args, options),
  },
});
const core = wrapCoreWithState(rawCore, db);

const sessionFile = join(sessionsDir, `2026-01-01T00-00-00_${SESSION}.jsonl`);
const message = (payload) => `${JSON.stringify({ type: "message", ...payload })}\n`;
writeFileSync(
  sessionFile,
  message({
    id: "seed",
    timestamp: isoAt(Date.now()),
    message: { role: "assistant", content: [{ type: "text", text: "seed" }] },
  }),
);

const failures = [];
const check = (name, ok, detail = "") => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}\n`);
};

const readEvents = () =>
  readdirSync(join(logDir, adapter.name))
    .map((name) => join(logDir, adapter.name, name))
    .flatMap((file) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean))
    .map((line) => JSON.parse(line));
const readReplies = () =>
  existsSync(repliesPath)
    ? readFileSync(repliesPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const tick = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));
const jobFor = (key) =>
  Object.values(core.state.jobs ?? {})
    .filter((item) => item.key === key)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] ?? null;

await core.handle({
  key: KEY,
  session: SESSION,
  dedupeId: "m1",
  authorId: "u-1",
  text: "e2e delivery",
  channel: "c1",
});
await tick(600);

const transient = jobFor(KEY);
const transientReplies = readReplies().filter((item) => item.key === KEY);
const retriedEvents = readEvents().filter((event) => event.event === "delivery-retried");

check(
  "E-1 a dropped reply is retried and lands exactly once",
  transientReplies.length === 1 && transient?.status === "done",
  `replies=${transientReplies.length} status=${transient?.status}`,
);
check(
  "E-2 the retry is recorded as an event, not silently swallowed",
  retriedEvents.length === 1,
  JSON.stringify(retriedEvents),
);
check(
  "E-3 the delivered part carries the platform message id",
  Boolean(transient?.parts?.[0]?.messageId),
  JSON.stringify(transient?.parts),
);

mode = "permanent";
clock.now += 1_000;
await core.handle({
  key: KEY,
  session: SESSION,
  dedupeId: "m2",
  authorId: "u-1",
  text: "e2e delivery permanent",
  channel: "c1",
});
await tick(600);

const failedJob = jobFor(KEY);
check(
  "E-4 a permanent failure ends failed, keeps the answer and says why",
  failedJob?.status === "failed" &&
    failedJob?.error === "reply-failed" &&
    failedJob?.answer === "answer body" &&
    String(failedJob?.deliveryError).includes("invalid_thread_ts"),
  JSON.stringify({
    status: failedJob?.status,
    error: failedJob?.error,
    deliveryError: failedJob?.deliveryError,
  }),
);

mode = "ok";
writeFileSync(
  join(commandDir, `1-redeliver.json`),
  `${JSON.stringify({ op: "redeliver", job: failedJob?.id ?? null, key: KEY, at: isoAt(Date.now()) })}\n`,
);
await core.drainCommands();
await tick(400);

const resent = jobFor(KEY);
const resentReplies = readReplies().filter((item) => item.key === KEY);
check(
  "E-5 redeliver resends the kept answer and closes the job",
  resent?.status === "done" && resent?.answer === undefined && resentReplies.length === 2,
  JSON.stringify({ status: resent?.status, answer: resent?.answer, replies: resentReplies.length }),
);

mode = "located";
clock.now += 1_000;
await core.handle({
  key: KEY,
  session: SESSION,
  dedupeId: "m3",
  authorId: "u-1",
  text: "e2e delivery located",
  channel: "c1",
});
await tick(600);

const located = jobFor(KEY);
const locatedReplies = readReplies().filter((item) => item.key === KEY);
const locatedEvents = readEvents().filter((event) => event.event === "delivery-located");
check(
  "E-6 a reply that landed under an error is adopted instead of duplicated",
  located?.status === "done" &&
    located?.parts?.[0]?.messageId === "m-located" &&
    locatedReplies.length === 2 &&
    locatedEvents.length === 1,
  JSON.stringify({
    status: located?.status,
    replies: locatedReplies.length,
    located: locatedEvents.length,
  }),
);

mode = "outage";
clock.now += 1_000;
await core.handle({
  key: KEY,
  session: SESSION,
  dedupeId: "m4",
  authorId: "u-1",
  text: "e2e delivery outage",
  channel: "c1",
});
await tick(600);

const queued = jobFor(KEY);
check(
  "E-7 a retryable outage leaves the job in the retry queue with a due time",
  queued?.status === "retrying" &&
    Boolean(queued?.deliveryRetryAt) &&
    queued?.answer === "answer body",
  JSON.stringify({ status: queued?.status, at: queued?.deliveryRetryAt }),
);

mode = "ok";
clock.now += 30_000;
await core.startDueDeliveries();
await tick(400);

const recovered = jobFor(KEY);
check(
  "E-8 the queued delivery lands once the platform is back, and the queue marker is cleared",
  recovered?.status === "done" &&
    recovered?.deliveryRetryAt === undefined &&
    recovered?.answer === undefined,
  JSON.stringify({ status: recovered?.status, retryAt: recovered?.deliveryRetryAt }),
);

mode = "outage";
clock.now += 1_000;
const toldBefore = readReplies().filter((item) => String(item.text).startsWith("E4001:")).length;
await core.handle({
  key: KEY,
  session: SESSION,
  dedupeId: "m5",
  authorId: "u-1",
  text: "e2e delivery gives up",
  channel: "c1",
});
await tick(600);
clock.now += 5 * 60_000 + 1;
await core.startDueDeliveries();
await tick(200);

const gaveUp = jobFor(KEY);
const told = readReplies()
  .filter((item) => String(item.text).startsWith("E4001:"))
  .slice(toldBefore);
check(
  "E-9 past the five-minute window the job fails and says E4001 once",
  gaveUp?.status === "failed" &&
    gaveUp?.error === "reply-failed" &&
    gaveUp?.code === "E4001" &&
    told.length === 1 &&
    told[0].text.includes("Content undelivered"),
  JSON.stringify({
    status: gaveUp?.status,
    error: gaveUp?.error,
    code: gaveUp?.code,
    told: told.length,
  }),
);

if (failures.length) {
  process.stderr.write(
    `\n${failures.length} failed:\n${failures.map((item) => `  ${item}`).join("\n")}\n`,
  );
  process.exit(1);
}
process.stdout.write(`\nall e2e delivery checks passed in ${dir}\n`);
process.exit(0);
