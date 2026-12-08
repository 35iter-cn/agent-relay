#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openStateDb } from "../../src/state/db.mjs";
import { loadState } from "../../src/state/load.mjs";

const { createCore } = await import("../../src/runtime/core.mjs");
const { adapterSurface } = await import("../fixtures/adapter-surface.mjs");
const { e2eWorker } = await import("../fixtures/rpc-e2e.mjs");
const { isoAt } = await import("../../src/shared/time.mjs");
const { writeJsonAtomic } = await import("../../src/shared/json.mjs");
const { emptyState } = await import("../../src/state/schema.mjs");

const KEY = "slack-1796600000000003-pi";
const SESSION = "fs-th-e2e";

const dir = mkdtempSync(join(tmpdir(), "relay-schedule-e2e-"));
const configDir = join(dir, ".config/agent-relay");
const logDir = join(configDir, "logs");
const sessionsDir = join(dir, "sessions");
const promptsDir = join(dir, "prompts");
const userPromptsDir = join(configDir, "prompts");
for (const path of [configDir, logDir, sessionsDir, promptsDir, userPromptsDir, join(configDir, "uploads")]) mkdirSync(path, { recursive: true });
writeFileSync(join(sessionsDir, `2026-01-01T00-00-00_${SESSION}.jsonl`), "{}\n");
for (const [name, body] of [
  ["common.md", "COMMON"],
  ["message.md", "CONV {{text}}"],
  ["scheduled.md", "<scheduled_round>\n{{head}}\n\n{{brief}}\n</scheduled_round>"],
]) writeFileSync(join(promptsDir, name), `${body}\n`);

const repliesPath = join(dir, "replies.jsonl");
const dispatched = [];

const adapter = {
  ...adapterSurface(),
  name: "e2e",
  allowedUser: "u-1",
  chunkLimit: 4000,
  timeoutMs: 120_000,
  maxWorkers: 1,
  queueDepth: 1,
  worker: "pi",
  piBin: "bash",
  sessionFor: () => SESSION,
  reply: async (inbound, text) => (appendFileSync(repliesPath, `${JSON.stringify({ key: inbound.key, text })}\n`), { messageId: `reply-${Date.now()}` }),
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
  stateFile: () => join(configDir, "relay-fake.json"),
  stateDb: () => join(configDir, "relay-fake.db"),
  commandDir: () => join(configDir, "relay-fake.cmd"),
};
const statePath = config.stateFile(adapter.name);
const commandDir = config.commandDir(adapter.name);
writeJsonAtomic(statePath, emptyState());
mkdirSync(commandDir, { recursive: true });

let skew = 0;
const makeCore = () =>
  createCore({
    adapter,
    config,
    deps: {
      workerFactory: e2eWorker({ answer: "这一轮做完了", holdOn: "SLOW", dispatched }),
      now: () => Date.now() + skew,
      log: () => {},
      stallGraceMs: 500,
      spawn: (bin, args, options) => spawn(bin, args, options),
    },
  });

const failures = [];
const check = (name, ok, detail = "") => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}\n`);
};
const readState = () => loadState(openStateDb(config.stateDb()));
const readReplies = () =>
  existsSync(repliesPath)
    ? readFileSync(repliesPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
const readEvents = () =>
  readdirSync(join(logDir, adapter.name))
    .map((name) => join(logDir, adapter.name, name))
    .flatMap((file) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean))
    .map((line) => JSON.parse(line));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const core1 = makeCore();
core1.state.convs[KEY] = {
  session: SESSION,
  rootText: "",
  lastMsgTs: null,
  activeJob: null,
  harnessSessionFile: join(sessionsDir, `2026-01-01T00-00-00_${SESSION}.jsonl`),
};
core1.save();

const command = (payload) => {
  const file = join(commandDir, `${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...payload })}\n`);
};
const drain = async (core) => {
  await core.drainCommands();
  await wait(150);
};

command({ op: "schedule", key: KEY, name: "d-late", prompt: "读进度", dueAt: new Date(Date.now() + 30_000).toISOString(), graceMs: 6 * 3_600_000 });
await drain(core1);
const scheduled = Object.values(readState().jobs).find((job) => job.inbound?.name === "d-late");
check("schedule lands as scheduled without spawning", scheduled?.status === "scheduled" && dispatched.length === 0, scheduled?.status);

skew = 31_000;
const core2 = makeCore();
await core2.recover();
const afterRecover = Object.values(readState().jobs).find((job) => job.inbound?.name === "d-late");
check("recover leaves a scheduled job alone instead of interrupting it", afterRecover?.status === "scheduled", afterRecover?.status);

core2.startDueJobs();
await wait(400);
const delivered = Object.values(readState().jobs).find((job) => job.inbound?.name === "d-late");
check("a missed due time still starts the turn once", dispatched.length === 1, `dispatched=${dispatched.length}`);
check("the late delay is recorded", (delivered?.lateMs ?? 0) >= 1000 && (delivered?.lateMs ?? 0) < 60_000, `${delivered?.lateMs}`);
check("the wake prompt carries the relay head and the brief", /\[relay\] kind=scheduled name=d-late/.test(dispatched[0] ?? "") && /读进度/.test(dispatched[0] ?? ""));
check("the turn replies once", readReplies().filter((item) => item.key === KEY).length === 1);
check("the event log records job-due", readEvents().some((event) => event.event === "job-due"));
skew = 31_000;
core2.startDueJobs();
await wait(300);
check("a second sweep starts nothing new", dispatched.length === 1, `dispatched=${dispatched.length}`);

command({ op: "schedule", key: KEY, name: "d-slow", prompt: "SLOW 这一轮会跑很久", dueAt: null });
await drain(core2);
await wait(400);
const running = Object.values(readState().jobs).find((job) => job.inbound?.name === "d-slow");
check("an immediate schedule starts a turn", running?.status === "running", running?.status);

const noticesBefore = readReplies().filter((item) => item.key === "notice").length;
const core3 = makeCore();
await core3.recover();
await wait(600);
const interrupted = Object.values(readState().jobs).find((job) => job.inbound?.name === "d-slow");
check("a restart drops the scheduled turn instead of interrupting it visibly", interrupted?.status === "cancelled", interrupted?.status);
check("no interrupt notice is posted for a scheduled turn", readReplies().filter((item) => item.key === "notice").length === noticesBefore);

if (failures.length) {
  process.stderr.write(`\n${failures.length} failure(s):\n${failures.map((item) => ` - ${item}`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write("ok\n");
process.exit(0);
