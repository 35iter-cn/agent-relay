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
const { seedPromptTree } = await import("../fixtures/prompts-seed.ts");
const { wrapCoreWithState } = await import("../fixtures/db-state.ts");
const { openStateDb } = await import("../../src/infra/sqlite/db.ts");
const KEY = "slack-1796633842660942-pi";
const SESSION = KEY;

const dir = mkdtempSync(join(tmpdir(), "relay-schedule-e2e-"));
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
writeFileSync(join(sessionsDir, `2026-01-01T00-00-00_${SESSION}.jsonl`), "{}\n");
seedPromptTree(promptsDir, {
  message: "CONV {{text}}",
  identity: "COMMON",
  scheduled:
    '<message kind="{{task_kind}}">\n<name>{{schedule_name}}</name>\n<at>{{schedule_at}}</at>\n<late>{{schedule_late_seconds}}s</late>\n\n{{brief}}\n</message>',
});

const repliesPath = join(dir, "replies.jsonl");
const dispatched = [];

const adapter = {
  ...adapterSurface(),
  name: "e2e",
  chunkLimit: 4000,
  timeoutMs: 120_000,
  maxWorkers: 1,
  queueDepth: 1,
  worker: "pi",
  piBin: "bash",
  sessionFor: (key) => key ?? SESSION,
  reply: async (inbound, text) => (
    appendFileSync(repliesPath, `${JSON.stringify({ key: inbound.key, text })}\n`),
    { messageId: `reply-${Date.now()}` }
  ),
  postNotice: async (text) => {
    appendFileSync(repliesPath, `${JSON.stringify({ key: "notice", text })}\n`);
    return { messageId: `notice-${Date.now()}` };
  },
  selfContext: (key) => ({ channel: "c1", thread: null, replyTo: key }),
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

let skew = 0;
const makeCore = () => {
  const db = openStateDb(config.stateDb());
  const raw = createCore({
    adapter,
    config,
    deps: {
      db,
      workerFactory: e2eWorker({ answer: "this round is done", holdOn: "SLOW", dispatched }),
      now: () => Date.now() + skew,
      log: () => {},
      stallGraceMs: 500,
      spawn: (bin, args, options) => spawn(bin, args, options),
    },
  });
  return wrapCoreWithState(raw, db);
};
const jobNamed = (core, name) =>
  Object.values(core.state.jobs).find((job) => job.inbound?.name === name);

const failures = [];
const check = (name, ok, detail = "") => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}\n`);
};
const readReplies = () =>
  existsSync(repliesPath)
    ? readFileSync(repliesPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const readEvents = () =>
  readdirSync(join(logDir, adapter.name))
    .map((name) => join(logDir, adapter.name, name))
    .flatMap((file) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean))
    .map((line) => JSON.parse(line));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sessionFile = join(sessionsDir, `2026-01-01T00-00-00_${SESSION}.jsonl`);
const seedSession = (core) => {
  const held = core.state.convs[KEY] ?? {
    session: SESSION,
    rootText: "",
    lastMsgTs: null,
    activeJob: null,
  };
  core.state.convs[KEY] = {
    ...held,
    session: SESSION,
    harnessSessionFile: sessionFile,
    harnessSessionId: SESSION,
  };
};
const core1 = makeCore();
seedSession(core1);

const command = (payload) => {
  const file = join(commandDir, `${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...payload })}\n`);
};
const drain = async (core) => {
  await core.drainCommands();
  await wait(150);
};

command({
  op: "schedule",
  key: KEY,
  name: "d-late",
  prompt: "read progress",
  dueAt: new Date(Date.now() + 30_000).toISOString(),
  graceMs: 6 * 3_600_000,
});
await drain(core1);
const scheduled = jobNamed(core1, "d-late");
check(
  "schedule lands as scheduled without spawning",
  scheduled?.status === "scheduled" && dispatched.length === 0,
  scheduled?.status,
);

skew = 31_000;
const core2 = makeCore();
seedSession(core2);
await core2.recover();
const afterRecover = jobNamed(core2, "d-late");
check(
  "recover leaves a scheduled job alone instead of interrupting it",
  afterRecover?.status === "scheduled",
  afterRecover?.status,
);

core2.startDueJobs();
await wait(400);
const delivered = jobNamed(core2, "d-late");
check(
  "a missed due time still starts the turn once",
  dispatched.length === 1,
  `dispatched=${dispatched.length}`,
);
check(
  "the late delay is recorded",
  (delivered?.lateMs ?? 0) >= 1000 && (delivered?.lateMs ?? 0) < 60_000,
  `${delivered?.lateMs}`,
);
check(
  "the scheduled prompt carries the origin tags and the brief",
  /<message kind="scheduled">\n<name>d-late<\/name>/.test(dispatched[0] ?? "") &&
    /read progress/.test(dispatched[0] ?? ""),
);
check("the turn replies once", readReplies().filter((item) => item.key === KEY).length === 1);
check(
  "the event log records job-due",
  readEvents().some((event) => event.event === "job-due"),
);
skew = 31_000;
core2.startDueJobs();
await wait(300);
check(
  "a second sweep starts nothing new",
  dispatched.length === 1,
  `dispatched=${dispatched.length}`,
);

command({
  op: "schedule",
  key: KEY,
  name: "d-slow",
  prompt: "SLOW this round will run for a long time",
  dueAt: null,
});
await drain(core2);
await wait(400);
const running = jobNamed(core2, "d-slow");
check("an immediate schedule starts a turn", running?.status === "running", running?.status);

const noticesBefore = readReplies().filter((item) => item.key === "notice").length;
const core3 = makeCore();
seedSession(core3);
await core3.recover();
await wait(600);
const interrupted = jobNamed(core3, "d-slow");
check(
  "a restart cancels the scheduled turn without interrupting it visibly",
  interrupted?.status === "cancelled",
  interrupted?.status,
);
check(
  "no interrupt notice is posted for a scheduled turn",
  readReplies().filter((item) => item.key === "notice").length === noticesBefore,
);
const resumed = readEvents().find(
  (event) => event.event === "boot-resume" && event.from === interrupted?.id && event.key === KEY,
);
check("a restart resumes the scheduled turn on its thread", Boolean(resumed));

if (failures.length) {
  process.stderr.write(
    `\n${failures.length} failure(s):\n${failures.map((item) => ` - ${item}`).join("\n")}\n`,
  );
  process.exit(1);
}
process.stdout.write("ok\n");
process.exit(0);
