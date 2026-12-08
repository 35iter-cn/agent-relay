#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const { createCore } = await import("../../src/runtime/core.mjs");
const { adapterSurface } = await import("../fixtures/adapter-surface.mjs");
const { e2eWorker } = await import("../fixtures/rpc-e2e.mjs");
const { handleLoopCommand } = await import("../../src/cli.mjs");
const { loopDueAt } = await import("../../src/loops/schedule.mjs");
const { listRounds } = await import("../../src/loops/history.mjs");
const { seedPromptTree } = await import("../fixtures/prompts-seed.mjs");

const dir = mkdtempSync(join(tmpdir(), "relay-loop-cron-e2e-"));
const configDir = join(dir, ".config/agent-relay");
const logDir = join(configDir, "logs");
const sessionsDir = join(dir, "sessions");
const promptsDir = join(dir, "prompts");
for (const path of [configDir, logDir, sessionsDir, promptsDir, join(configDir, "loops"), join(configDir, "uploads")]) {
  mkdirSync(path, { recursive: true });
}
seedPromptTree(promptsDir, {
  identity: "COMMON {{surface}}",
  loopPromptBody: "{{loop_prompt}}",
});

const repliesPath = join(dir, "replies.jsonl");
const dispatched = [];

const config = {
  home: dir,
  cwd: dir,
  configDir,
  logDir,
  promptsDir,
  userPromptsDir: join(configDir, "prompts"),
  uploadsDir: join(configDir, "uploads"),
  loopHistoryDir: join(configDir, "loops"),
  cli: "agent-relay",
  readEnv: () => ({}),
  envFile: (name) => join(configDir, name),
  stateFile: () => join(configDir, "relay-fake.json"),
  stateDb: () => join(configDir, "relay-e2e.db"),
  commandDir: () => join(configDir, "relay-fake.cmd"),
};

const adapter = {
  ...adapterSurface(),
  name: "slack",
  allowedUser: "u-1",
  chunkLimit: 4000,
  timeoutMs: 120_000,
  maxWorkers: 1,
  queueDepth: 1,
  worker: "pi",
  piBin: "bash",
  sessionFor: (key) => `fs-${key}`,
  reply: async (ctx, text) => (appendFileSync(repliesPath, `${JSON.stringify({ key: ctx.key, text })}\n`), { messageId: `reply-${Date.now()}` }),
  postNotice: async (text) => {
    appendFileSync(repliesPath, `${JSON.stringify({ key: "notice", text })}\n`);
    return { messageId: `notice-${Date.now()}` };
  },
};

mkdirSync(config.commandDir(adapter.name), { recursive: true });

const core = createCore({ adapter, config, deps: { log: () => {}, workerFactory: e2eWorker({ answer: "这一轮做完了", dispatched }) } });

const failures = [];
const check = (name, ok, detail = "") => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}\n`);
};
const readReplies = () =>
  existsSync(repliesPath)
    ? readFileSync(repliesPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const promptFile = join(config.configDir, "prompts", "loops", "probe-slack", "prompt.md");
mkdirSync(dirname(promptFile), { recursive: true });
writeFileSync(promptFile, "看 CI\n");

const drainer = setInterval(() => core.drainCommands().catch(() => {}), 50);
try {
  await handleLoopCommand(["create", "--bot", "pi", "--slug", "probe", "--cron", "* * * * *", "--prompt-file", promptFile], config, () => {}, {
    env: { AGENT_RELAY_PLATFORM: "slack" },
  });
} finally {
  clearInterval(drainer);
}
await core.drainCommands();

const created = core.state.loops["probe-slack"];
check("the CLI command file creates a cron loop in the daemon", created?.cron === "* * * * *", JSON.stringify(created?.cron));
check("the cron loop carries no interval and no one-shot moment", created?.every === undefined && created?.at === undefined);

core.state.loops["probe-slack"].lastRunAt = new Date(Date.now() - 5 * 60_000).toISOString();
core.save();
const firstTick = await core.startDueLoops();
await wait(1500);
check("a due cron loop starts exactly one round", firstTick === 1, `started=${firstTick}`);
check("the round runs in a fresh session", Object.values(core.state.jobs).some((job) => job.kind === "loop" && job.key === "probe-slack-r1"));
check("the round output is posted once", readReplies().length === 1, JSON.stringify(readReplies().map((item) => item.key)));
const afterRound = core.state.loops["probe-slack"];
check("the cron loop stays armed after its round", afterRound.state === "armed", afterRound.state);
check("the round is recorded as ok", afterRound.lastOutcome === "ok", afterRound.lastOutcome);
check("the history holds one round", listRounds(config.loopHistoryDir, "probe-slack").length === 1);

const nextDue = loopDueAt(afterRound);
const lastRunMs = Date.parse(afterRound.lastRunAt ?? "");
// 相对 lastRunAt 断言下一分钟，不跟墙钟比——整套 e2e 跑到分钟边界时 nextDue > Date.now() 会误杀
check(
  "the next round is the next cron minute",
  Number.isFinite(nextDue) && Number.isFinite(lastRunMs) && nextDue > lastRunMs && nextDue % 60_000 === 0,
  `${nextDue} last=${afterRound.lastRunAt}`,
);
// 安静 tick 单独钉住 lastRunAt，避开 cron 分钟边界的竞态
afterRound.lastRunAt = new Date().toISOString();
core.save();
const secondTick = await core.startDueLoops();
check("a tick before the next match starts nothing", secondTick === 0, `started=${secondTick}`);

const listCli = [];
const stdout = process.stdout.write;
process.stdout.write = (chunk) => (listCli.push(String(chunk)), true);
const showDrainer = setInterval(() => core.drainCommands().catch(() => {}), 50);
try {
  // show 走 liveLoops → loop-list；没有 drain 就退回空 JSON，DB 模式下必 not-found
  await handleLoopCommand(["show", "probe-slack"], config, () => {});
} finally {
  clearInterval(showDrainer);
  process.stdout.write = stdout;
}
check("loop show prints the cron schedule", /schedule: cron \* \* \* \* \*/.test(listCli.join("")), listCli.join(""));

if (failures.length) {
  process.stdout.write(`\n${failures.length} failed:\n${failures.map((item) => `- ${item}`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write("ok\n");
process.exit(0);
