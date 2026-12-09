#!/usr/bin/env bun
// 重载的现场：真 CLI 子进程 → 真 command file → 真 core → 真 SQLite 文件。
// 只把 IM 投递faked掉，其余都是真的。
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { isoAt } from "../../src/shared/time.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { createCore } = await import("../../src/runtime/core.mjs");
const { adapterSurface } = await import("../fixtures/adapter-surface.mjs");
const { e2eWorker } = await import("../fixtures/rpc-e2e.mjs");
const { seedPromptTree } = await import("../fixtures/prompts-seed.mjs");
const { openStateDb } = await import("../../src/state/db.mjs");
const { setConversationSoul, upsertSoul } = await import("../../src/state/souls.mjs");

const KEY = "slack-1796633842660939-pi";
const SESSION = KEY;
const OTHER_TS = "1796633842.660940";

const dir = mkdtempSync(join(tmpdir(), "relay-e2e-reload-"));
const configDir = join(dir, ".config/agent-relay");
const logDir = join(configDir, "logs");
const sessionsDir = join(dir, "sessions");
const promptsDir = join(dir, "prompts");
const userPromptsDir = join(configDir, "prompts");
for (const path of [configDir, logDir, sessionsDir, promptsDir, userPromptsDir, join(configDir, "uploads")]) mkdirSync(path, { recursive: true });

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
]) writeFileSync(join(messagesDir, name), `${body}\n`);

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
  stateDb: () => join(configDir, "relay-e2e.db"),
  // 真 CLI 的 createConfig 算的是这个路径：改了就送不到同一个 daemon。
  commandDir: () => join(configDir, "relay-slack.cmd"),
};
mkdirSync(config.commandDir(), { recursive: true });

const db = openStateDb(config.stateDb());
const now = Date.now();
const seedConversation = (threadTs, rootText) => {
  db.query("INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)")
    .run(threadTs, "c1", "user", rootText, now, now);
  const threadId = db.query("SELECT id FROM threads WHERE thread_ts = ?").get(threadTs).id;
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(threadId, "pi", now);
  return db.query("SELECT id FROM conversations WHERE thread_id = ?").get(threadId).id;
};
const mineId = seedConversation("1796633842.660939", "这条会被重载");
const otherId = seedConversation(OTHER_TS, "另一条，不动它");

const sessionFile = join(sessionsDir, `2026-01-01T00-00-00_${SESSION}.jsonl`);
writeFileSync(
  sessionFile,
  `${JSON.stringify({ type: "message", id: "seed", timestamp: isoAt(Date.now()), message: { role: "assistant", content: [{ type: "text", text: "seed" }] } })}\n`,
);

const prompts = [];
// 每开一次 worker 就换一个会话句柄：不这样的话重载前后库里是同一个 id，看不出换没换。
let workerLaunch = 0;
const e2eWorkerFactory = e2eWorker({ answer: "答案正文", delayMs: 1_200, dispatched: prompts });
const core = createCore({
  adapter: {
    ...adapterSurface(),
    name: "e2e-reload",
    allowedUser: "u-1",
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
    workerFactory: (options) => e2eWorkerFactory({ ...options, session: `${options.session ?? ""}#${(workerLaunch += 1)}` }),
    db,
    log: (level, ...parts) => {
      if (level === "error") process.stderr.write(`[${level}] ${parts.join(" ")}\n`);
    },
  },
});

// 命令队列的轮询在 serve 里（src/cli.mjs），不在 core 里：e2e 自己摇。
const drain = setInterval(() => {
  core.drainCommands().catch((error) => process.stderr.write(`[drain] ${String(error?.message ?? error)}\n`));
}, 100);

const failures = [];
const check = (name, ok, detail = "") => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}\n`);
};
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const conversationRow = () =>
  db.query("SELECT * FROM conversations WHERE thread_id = (SELECT id FROM threads WHERE thread_ts = ?)").get("1796633842.660939");
const otherRow = () => db.query("SELECT agent_session_id, reset_pending FROM conversations WHERE id = ?").get(otherId);

/** 真 CLI，走真 command file。异步是必须的：spawnSync 按住事件循环，命令队列就没人摇。 */
const cli = (args, conversationId) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "../../src/cli.mjs"), ...args], {
      env: { ...process.env, AGENT_RELAY_CONFIG_DIR: configDir, AGENT_RELAY_CONVERSATION_ID: String(conversationId) },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
  });

const message = (dedupeId, text) => ({ key: KEY, session: SESSION, dedupeId, authorId: "u-1", authorType: "human", text, channel: "c1" });

// 身份先绑好：绑定本身也会置一次冷启动，先让它被第一条消息花掉，
// 后面那次冷启动才只能来自重载。
const soul = upsertSoul(db, { name: "reviewer", content: "你只做严格评审。", at: now });
setConversationSoul(db, mineId, soul.id);

await core.handle(message("m1", "第一问"));
await tick(500);
if (process.env.SMOKE_DEBUG) {
  process.stderr.write(`DEBUG convs=${JSON.stringify(core.state.convs)}\n`);
  process.stderr.write(`DEBUG threads=${JSON.stringify(db.query("SELECT id,thread_ts FROM threads").all())}\n`);
  process.stderr.write(`DEBUG convs_rows=${JSON.stringify(db.query("SELECT id,thread_id,bot_id,agent_session_id FROM conversations").all())}\n`);
  process.stderr.write(`DEBUG prompts=${JSON.stringify(prompts)}\n`);
}
const first = conversationRow();
check(
  "E-10 the conversation is warm: a live harness session and no reload waiting",
  Boolean(first?.agent_session_id) && first?.reset_pending === 0,
  JSON.stringify({ conversation: first?.id ?? null, agent_session_id: first?.agent_session_id ?? null, reset_pending: first?.reset_pending ?? null }),
);

const status = await cli(["conversation", "status"], first.id);
check(
  "E-10 conversation status prints this row's session id, the pending flag and the soul",
  status.code === 0 && status.out.includes(`"agent_session_id":"${first.agent_session_id}"`) && status.out.includes('"reset_pending":false'),
  JSON.stringify({ code: status.code, out: status.out, err: status.err }),
);

const reload = await cli(["conversation", "reload"], first.id);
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
  JSON.stringify({ reset_pending: afterReload.reset_pending, agent_session_id: afterReload.agent_session_id }),
);
check(
  "E-11 only the conversation asking is reloaded",
  otherRow().reset_pending === 0 && otherRow().agent_session_id === null,
  JSON.stringify(otherRow()),
);
check(
  "E-11 the reload did not move the identity",
  db.query("SELECT soul_id FROM conversations WHERE id = ?").get(mineId).soul_id === soul.id,
  JSON.stringify({ soul_id: db.query("SELECT soul_id FROM conversations WHERE id = ?").get(mineId).soul_id }),
);

await tick(1_600);
const survived = db.query("SELECT reset_pending, agent_session_id, soul_id FROM conversations WHERE id = ?").get(mineId);
check(
  "E-11 the flag survives the round that asked for it: nothing spent it yet",
  survived.reset_pending === 1 && survived.agent_session_id === first.agent_session_id,
  JSON.stringify(survived),
);

await core.handle(message("m2", "第二问"));
await tick(1_600);
const afterNext = conversationRow();
const secondPrompt = prompts.at(-1) ?? "";
if (process.env.SMOKE_DEBUG) process.stderr.write(`DEBUG p0=${JSON.stringify(prompts[0])}\nDEBUG p1=${JSON.stringify(secondPrompt)}\n`);
check(
  "E-12 the next ordinary message starts cold: a new harness session and the flag spent",
  afterNext.reset_pending === 0 && afterNext.agent_session_id && afterNext.agent_session_id !== first.agent_session_id,
  JSON.stringify({ reset_pending: afterNext.reset_pending, agent_session_id: afterNext.agent_session_id }),
);
check(
  "E-12 the cold round carries the full first-turn prompt, and the soul outlived the reload",
  secondPrompt.includes("COMMON") && secondPrompt.includes("<soul") && secondPrompt.includes("第二问"),
  JSON.stringify({ common: secondPrompt.includes("COMMON"), soul: secondPrompt.includes("<soul"), length: secondPrompt.length }),
);

clearInterval(drain);
if (failures.length) {
  process.stderr.write(`\n${failures.length} failed:\n${failures.map((item) => `  ${item}`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`\nall e2e conversation-reload checks passed in ${dir}\n`);
process.exit(0);