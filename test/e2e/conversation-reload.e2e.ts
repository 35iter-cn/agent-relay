#!/usr/bin/env bun
// The : real CLI subprocess → real command file → real core → real SQLite file.
// Only the IM delivery is faked; everything else is real.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { isoAt } from "../../src/domain/shared/time.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { createCore } = await import("../../src/wire.ts");
const { adapterSurface } = await import("../fixtures/adapter-surface.ts");
const { e2eWorker } = await import("../fixtures/rpc-e2e.ts");
const { seedPromptTree } = await import("../fixtures/prompts-seed.ts");
const { openStateDb } = await import("../../src/infra/sqlite/db.ts");
const { setConversationSoul, upsertSoul } = await import("../../src/adapters/persistence/souls.ts");
const { wrapCoreWithState } = await import("../fixtures/db-state.ts");

const KEY = "slack-1796633842660939-pi";
const SESSION = KEY;
const OTHER_TS = "1796633842.660940";

const dir = mkdtempSync(join(tmpdir(), "relay-e2e-reload-"));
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
  message: "<message>{{text}}</message>",
  identity: "COMMON surface={{surface}}",
  notice: "NOTICE id={{notice_id}}",
});
const messagesDir = join(promptsDir, "messages");
mkdirSync(messagesDir, { recursive: true });
for (const [name, body] of [
  ["stall-notice.md", "Task: {{task}}"],
  ["restart.md", "RESTART"],
  ["interrupt.md", "INTERRUPTED"],
  ["empty-prompt.md", "EMPTY {{prompts_dir}}"],
])
  writeFileSync(join(messagesDir, name), `${body}\n`);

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
  stateDb: () => join(configDir, "relay-slack.db"),
  // The real CLI's createConfig computes this path: change it and it won't reach the same daemon.
  commandDir: () => join(configDir, "relay-slack.cmd"),
};
mkdirSync(config.commandDir(), { recursive: true });

const db = openStateDb(config.stateDb());
const now = Date.now();
const seedConversation = (threadTs, rootText) => {
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run(threadTs, "c1", "user", rootText, now, now);
  const threadId = db.query("SELECT id FROM threads WHERE thread_ts = ?").get(threadTs).id;
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(
    threadId,
    "pi",
    now,
  );
  return db.query("SELECT id FROM conversations WHERE thread_id = ?").get(threadId).id;
};
const mineId = seedConversation("1796633842.660939", "this one will be reloaded");
const otherId = seedConversation(OTHER_TS, "another one, leave it alone");

const sessionFile = join(sessionsDir, `2026-01-01T00-00-00_${SESSION}.jsonl`);
writeFileSync(
  sessionFile,
  `${JSON.stringify({ type: "message", id: "seed", timestamp: isoAt(Date.now()), message: { role: "assistant", content: [{ type: "text", text: "seed" }] } })}\n`,
);

const prompts = [];
// Each worker open swaps the session handle: otherwise the DB has the same id before and after the reload, and you can't tell whether it swapped.
let workerLaunch = 0;
const e2eWorkerFactory = e2eWorker({ answer: "answer body", delayMs: 1_200, dispatched: prompts });
const rawCore = createCore({
  adapter: {
    ...adapterSurface(),
    name: "e2e-reload",
    chunkLimit: 4000,
    timeoutMs: 60_000,
    maxWorkers: 1,
    queueDepth: 1,
    worker: "pi",
    piBin: "bash",
    replyRules: "RULES",
    sessionFor: (key) => key ?? SESSION,
    reply: async () => ({ messageId: `reply-${Date.now()}` }),
    postNotice: async () => ({ messageId: "notice-1" }),
  },
  config,
  deps: {
    workerFactory: (options) =>
      e2eWorkerFactory({ ...options, session: `${options.session ?? ""}#${(workerLaunch += 1)}` }),
    db,
    log: (level, ...parts) => {
      if (level === "error") process.stderr.write(`[${level}] ${parts.join(" ")}\n`);
    },
  },
});
const core = wrapCoreWithState(rawCore, db);

// The command queue polling is in serve (src/cli/serve.ts), not in core: e2e shakes it itself.
const drain = setInterval(() => {
  core
    .drainCommands()
    .catch((error) => process.stderr.write(`[drain] ${String(error?.message ?? error)}\n`));
}, 100);

const failures = [];
const check = (name, ok, detail = "") => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}\n`);
};
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const derivedSid = `  (SELECT agent_session_id FROM jobs
     WHERE conversation_id = conversations.id AND agent_session_id IS NOT NULL
     ORDER BY id DESC LIMIT 1) AS agent_session_id`;
const conversationRow = () =>
  db
    .query(
      `SELECT conversations.*,\n${derivedSid}\n  FROM conversations WHERE conversations.thread_id = (SELECT id FROM threads WHERE thread_ts = ?)`,
    )
    .get("1796633842.660939");
const otherRow = () =>
  db.query(`SELECT reset_pending,\n${derivedSid}\n  FROM conversations WHERE id = ?`).get(otherId);

/** Real CLI, via the real command file. Async is required: spawnSync holds the event loop, so nobody shakes the command queue. */
const cli = (args, harnessSessionId) =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "../../src/main.ts"), ...args],
      {
        env: {
          ...process.env,
          AGENT_RELAY_CONFIG_DIR: configDir,
          PI_SESSION_ID: String(harnessSessionId),
        },
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
  });

const message = (dedupeId, text) => ({
  key: KEY,
  session: SESSION,
  dedupeId,
  authorId: "u-1",
  authorType: "human",
  text,
  channel: "c1",
});

// Bind the identity first: the binding itself also sets a cold start once; let it be spent by the first message first,
// only then can the later cold start come from the reload.
const soul = upsertSoul(db, { name: "reviewer", content: "You only do strict review.", at: now });
setConversationSoul(db, mineId, soul.id);

await core.handle(message("m1", "first question"));
await tick(500);
if (process.env.SMOKE_DEBUG) {
  process.stderr.write(`DEBUG convs=${JSON.stringify(core.state.convs)}\n`);
  process.stderr.write(
    `DEBUG threads=${JSON.stringify(db.query("SELECT id,thread_ts FROM threads").all())}\n`,
  );
  process.stderr.write(
    `DEBUG convs_rows=${JSON.stringify(db.query("SELECT id,thread_id,bot_id FROM conversations").all())}\n`,
  );
  process.stderr.write(`DEBUG prompts=${JSON.stringify(prompts)}\n`);
}
const first = conversationRow();
check(
  "E-10 the conversation is warm: a live harness session and no reload waiting",
  Boolean(first?.agent_session_id) && first?.reset_pending === 0,
  JSON.stringify({
    conversation: first?.id ?? null,
    agent_session_id: first?.agent_session_id ?? null,
    reset_pending: first?.reset_pending ?? null,
  }),
);

const status = await cli(["conversation", "status"], first.agent_session_id);
check(
  "E-10 conversation status prints this row's session id, the pending flag and the soul",
  status.code === 0 &&
    status.out.includes(`"agent_session_id":"${first.agent_session_id}"`) &&
    status.out.includes('"reset_pending":false'),
  JSON.stringify({ code: status.code, out: status.out, err: status.err }),
);

const reload = await cli(["conversation", "reload"], first.agent_session_id);
const afterReload = conversationRow();
check(
  "E-11 reload hands back the session it drops and says when it lands",
  reload.code === 0 &&
    reload.out.includes(`"session":"${first.agent_session_id}"`) &&
    reload.out.includes('"takesEffect":"next-message"'),
  JSON.stringify({ code: reload.code, out: reload.out, err: reload.err }),
);
check(
  "E-11 the reload sets the flag without disturbing the row of the turn still running",
  afterReload.reset_pending === 1 && afterReload.agent_session_id === first.agent_session_id,
  JSON.stringify({
    reset_pending: afterReload.reset_pending,
    agent_session_id: afterReload.agent_session_id,
  }),
);
check(
  "E-11 only the conversation asking is reloaded",
  otherRow().reset_pending === 0 && otherRow().agent_session_id === null,
  JSON.stringify(otherRow()),
);
check(
  "E-11 the reload did not move the identity",
  db.query("SELECT soul_id FROM conversations WHERE id = ?").get(mineId).soul_id === soul.id,
  JSON.stringify({
    soul_id: db.query("SELECT soul_id FROM conversations WHERE id = ?").get(mineId).soul_id,
  }),
);

await tick(1_600);
const survived = db
  .query(`SELECT reset_pending, soul_id,\n${derivedSid}\n  FROM conversations WHERE id = ?`)
  .get(mineId);
check(
  "E-11 the flag survives the round that asked for it: nothing spent it yet",
  survived.reset_pending === 1 && survived.agent_session_id === first.agent_session_id,
  JSON.stringify(survived),
);

await core.handle(message("m2", "second question"));
await tick(1_600);
const afterNext = conversationRow();
const secondPrompt = prompts.at(-1) ?? "";
if (process.env.SMOKE_DEBUG)
  process.stderr.write(
    `DEBUG p0=${JSON.stringify(prompts[0])}\nDEBUG p1=${JSON.stringify(secondPrompt)}\n`,
  );
check(
  "E-12 the next ordinary message starts cold: a new harness session and the flag spent",
  afterNext.reset_pending === 0 &&
    afterNext.agent_session_id &&
    afterNext.agent_session_id !== first.agent_session_id,
  JSON.stringify({
    reset_pending: afterNext.reset_pending,
    agent_session_id: afterNext.agent_session_id,
  }),
);
check(
  "E-12 the cold round carries the full first-turn prompt, and the soul outlived the reload",
  secondPrompt.includes("COMMON") &&
    secondPrompt.includes("<soul") &&
    secondPrompt.includes("second question"),
  JSON.stringify({
    common: secondPrompt.includes("COMMON"),
    soul: secondPrompt.includes("<soul"),
    length: secondPrompt.length,
  }),
);

clearInterval(drain);
if (failures.length) {
  process.stderr.write(
    `\n${failures.length} failed:\n${failures.map((item) => `  ${item}`).join("\n")}\n`,
  );
  process.exit(1);
}
process.stdout.write(`\nall e2e conversation-reload checks passed in ${dir}\n`);
process.exit(0);
