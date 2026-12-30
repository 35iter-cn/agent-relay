#!/usr/bin/env bun
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { createCore } = await import("../../src/wire.ts");
const { adapterSurface } = await import("../fixtures/adapter-surface.ts");
const { createWorkerFactory } = await import("../../src/adapters/workers/factory.ts");
const { seedPromptTree } = await import("../fixtures/prompts-seed.ts");
const { wrapCoreWithState } = await import("../fixtures/db-state.ts");
const { openStateDb } = await import("../../src/infra/sqlite/db.ts");

const dir = mkdtempSync(join(tmpdir(), "relay-e2e-omp-"));
const configDir = join(dir, ".config/agent-relay");
const logDir = join(configDir, "logs");
const promptsDir = join(dir, "prompts");
const userPromptsDir = join(configDir, "prompts");
const uploadsDir = join(configDir, "uploads");
for (const path of [configDir, logDir, promptsDir, userPromptsDir, uploadsDir])
  mkdirSync(path, { recursive: true });
seedPromptTree(promptsDir, { message: "CONV {{text}}", identity: "COMMON" });

const fakeBin = join(dir, "omp");
copyFileSync(join(import.meta.dirname, "../fixtures/omp-acp-stub.ts"), fakeBin);
chmodSync(fakeBin, 0o755);
const spawnLog = join(dir, "spawns.log");
process.env.OMP_STUB_SPAWN_LOG = spawnLog;

const repliesPath = join(dir, "replies.jsonl");
const config = {
  home: dir,
  cwd: dir,
  configDir,
  logDir,
  promptsDir,
  userPromptsDir,
  uploadsDir,
  cli: "agent-relay",
  readEnv: () => ({}),
  envFile: (name) => join(configDir, name),
  stateDb: () => join(configDir, "relay-omp-e2e.db"),
  commandDir: () => join(configDir, "relay-omp.cmd"),
};
const adapter = {
  ...adapterSurface(),
  name: "e2e-omp",
  chunkLimit: 4000,
  timeoutMs: 60_000,
  maxWorkers: 1,
  queueDepth: 1,
  worker: "omp",
  piBin: fakeBin,
  bots: { omp: { name: "omp", agent: fakeBin } },
  replyRules: "RULES",
  sessionFor: (key) => key,
  reply: async (ctx, text) => {
    appendFileSync(repliesPath, `${JSON.stringify({ key: ctx.key, text })}\n`);
    return { messageId: `reply-${Date.now()}-${Math.random()}` };
  },
  postNotice: async (text) => {
    appendFileSync(repliesPath, `${JSON.stringify({ key: "notice", text })}\n`);
    return { messageId: `notice-${Date.now()}` };
  },
};

const db = openStateDb(config.stateDb());
const rawCore = createCore({
  adapter,
  config,
  deps: { db, log: () => {}, workerFactoryForKind: createWorkerFactory },
});
const core = wrapCoreWithState(rawCore, db);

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
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (key, ts, text) =>
  core.handle({
    key,
    session: key,
    dedupeId: ts,
    authorId: "u-1",
    authorType: "human",
    text,
    channel: "C1",
    replyTo: ts,
    messageId: ts,
  });

const keyA = "slack-1798640001.000001-omp";
const keyB = "slack-1798640002.000002-omp";
await send(keyA, "1798640001.000001", "first omp question");
for (let i = 0; i < 100 && readReplies().length < 1; i += 1) await wait(50);
await send(keyB, "1798640002.000002", "second omp question");
for (let i = 0; i < 100 && readReplies().length < 2; i += 1) await wait(50);

const replies = readReplies();
const spawns = existsSync(spawnLog)
  ? readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean)
  : [];
check(
  "two omp conversations spawn only one ACP pool process",
  spawns.length === 1,
  JSON.stringify(spawns),
);
check(
  "each omp conversation receives its own session's terminal reply once",
  replies.length === 2 &&
    replies[0].text === "OMP-FINAL-e2e-omp-1-" + replies[0].text.split("-").at(-1) &&
    replies[1].text.startsWith("OMP-FINAL-e2e-omp-2-") &&
    replies[0].text !== replies[1].text,
  JSON.stringify(replies),
);
check(
  "tool-boundary narration never reaches Slack and the max_tokens terminal is kept",
  replies.every((item) => !String(item.text).includes("NARRATION-BEFORE-TOOL")),
  JSON.stringify(replies),
);
check(
  "both conversations recorded distinct agent_session_id values",
  core.state.convs[keyA]?.agentSessionId &&
    core.state.convs[keyB]?.agentSessionId &&
    core.state.convs[keyA].agentSessionId !== core.state.convs[keyB].agentSessionId,
  JSON.stringify({
    a: core.state.convs[keyA]?.agentSessionId,
    b: core.state.convs[keyB]?.agentSessionId,
  }),
);
const jobRows = db
  .query("SELECT id, error_code, loop_output FROM jobs WHERE key IN (?, ?) ORDER BY id")
  .all(keyA, keyB);
check(
  "both terminal jobs ended done with no error code",
  jobRows.length === 2 && jobRows.every((job) => job.error_code == null && job.loop_output == null),
  JSON.stringify(jobRows),
);

if (failures.length) {
  process.stdout.write(
    `\n${failures.length} failed:\n${failures.map((item) => `- ${item}`).join("\n")}\n`,
  );
  process.exit(1);
}
process.stdout.write("ok\n");
process.exit(0);
