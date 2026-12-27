#!/usr/bin/env bun
import { spawn } from "node:child_process";
import {
  appendFileSync,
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

const KEY = "slack-1796633842660941-pi";
const SESSION = KEY;
const WORKER_MS = 3_000;
const WAIT_MS = 20_000;

const dir = mkdtempSync(join(tmpdir(), "relay-e2e-nt-"));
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

const repliesPath = join(dir, "replies.jsonl");

const adapter = {
  ...adapterSurface(),
  name: "e2e-nt",
  chunkLimit: 4000,
  timeoutMs: 0,
  maxWorkers: 1,
  queueDepth: 1,
  worker: "pi",
  piBin: "bash",
  replyRules: "RULES",
  sessionFor: (key) => key ?? SESSION,
  reply: async (inbound, text) => (
    appendFileSync(repliesPath, `${JSON.stringify({ key: inbound.key, text })}\n`),
    { messageId: `reply-${Date.now()}` }
  ),
  postNotice: async (text) => (
    appendFileSync(repliesPath, `${JSON.stringify({ key: "notice", text })}\n`),
    { messageId: `notice-${Date.now()}` }
  ),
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

mkdirSync(config.commandDir(adapter.name), { recursive: true });

const db = openStateDb(config.stateDb());
const rawCore = createCore({
  adapter,
  config,
  deps: {
    db,
    workerFactory: e2eWorker({ answer: "worked-to-the-end", delayMs: 3000 }),
    log: (level, ...parts) => {
      if (level === "error" || level === "warn")
        process.stderr.write(`[${level}] ${parts.join(" ")}\n`);
    },
    stallGraceMs: 1_000,
    spawn,
  },
});
const core = wrapCoreWithState(rawCore, db);

const sessionFile = join(sessionsDir, `2026-01-01T00-00-00_${SESSION}.jsonl`);
writeFileSync(
  sessionFile,
  `${JSON.stringify({ type: "message", id: "seed", timestamp: isoAt(Date.now()), message: { role: "assistant", content: [{ type: "text", text: "seed" }] } })}\n`,
);

const failures = [];
const check = (name, ok, detail = "") => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}\n`);
};

const readReplies = () =>
  readFileSync(repliesPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const readEvents = () =>
  readdirSync(join(logDir, adapter.name))
    .map((name) => join(logDir, adapter.name, name))
    .flatMap((file) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean))
    .map((line) => JSON.parse(line));

const startedAt = Date.now();
await core.handle({
  key: KEY,
  session: SESSION,
  dedupeId: "m1",
  authorId: "u-1",
  text: "a turn that takes its time",
  channel: "c1",
});

while (Date.now() - startedAt < WAIT_MS) {
  let replies = [];
  try {
    replies = readReplies();
  } catch {}
  if (replies.length) break;
  await new Promise((resolve) => setTimeout(resolve, 100));
}

const elapsed = Date.now() - startedAt;
const replies = readReplies();
const job = Object.values(core.state.jobs ?? {})[0] ?? {};
const events = readEvents();
const answer = replies.map((reply) => reply.text).join("\n");

check(
  "the turn was allowed to run past any built-in cap",
  elapsed >= WORKER_MS,
  `elapsed ${elapsed}ms`,
);
check(
  "the worker's output came back intact",
  /worked-to-the-end/.test(answer),
  answer.slice(0, 200),
);
check(
  "nothing was terminated for taking too long",
  !/terminat|over \d+ minutes/i.test(answer),
  answer.slice(0, 200),
);
check(
  "the job ended delivered, not failed or cancelled",
  !/failed|cancelled|interrupted/.test(String(job.status)),
  String(job.status),
);
check("no timeout-stop event was written", !events.some((event) => event.event === "timeout-stop"));

if (failures.length) {
  process.stderr.write(`\n${failures.length} failure(s)\n`);
  process.exit(1);
}
process.stdout.write("\nno-timeout e2e ok\n");
process.exit(0);
