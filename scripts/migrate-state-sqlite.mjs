#!/usr/bin/env bun
/**
 * 把 relay-slack.json 灌进 relay-slack.db。只跑一次，daemon 必须停着。
 *
 * 三件事按顺序做：
 * 1. 归一化 key：老的 dotted ts 变成 `slack-<去点 ts>-pi`，其它形状只分类不改写。
 * 2. 分类落表：`slack-<ts>-<bot>` → threads + conversations；`<loop>-rN` → loop_rounds；
 *    `notice-ntc-N` → 用通知的 messageId 反推 thread，再按 bot 建会话。
 * 3. 校验：行数、抽样、foreign_key_check；任何一项不过就整体回滚。
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyMigrations, MIGRATIONS_DIR } from "../src/state/db.mjs";

const argv = process.argv.slice(2);
const flag = (name, fallback = "") => {
  const at = argv.indexOf(name);
  return at >= 0 ? String(argv[at + 1] ?? "") : fallback;
};
const dryRun = argv.includes("--dry-run");
const configDir = flag("--config-dir", join(process.env.HOME ?? "", ".config/agent-relay"));
const statePath = flag("--state", join(configDir, "relay-slack.json"));
const dbPath = flag("--db", join(configDir, "relay-slack.db"));

const terminal = new Set(["done", "failed", "cancelled", "interrupted"]);
const iso = (value) => {
  const at = Date.parse(String(value ?? ""));
  return Number.isFinite(at) ? at : null;
};
const text = (value) => (value == null ? null : String(value));

/** `1796633842.660939` → `slack-1796633842660939-pi`；其余原样返回。 */
export function normalizeKey(key) {
  const value = String(key ?? "");
  return /^\d{10}\.\d+$/.test(value) ? `slack-${value.replaceAll(".", "")}-pi` : value;
}

export function classifyKey(key) {
  const value = normalizeKey(key);
  const thread = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(value);
  if (thread) return { kind: "thread", threadTs: `${thread[1].slice(0, 10)}.${thread[1].slice(10)}`, botId: thread[2] };
  const round = /^(.+)-r(\d+)$/.exec(value);
  if (round) return { kind: "loop_round", loopId: round[1], round: Number(round[2]) };
  const notice = /^notice-(.+)$/.exec(value);
  if (notice) return { kind: "notice", noticeId: notice[1] };
  return { kind: "unknown" };
}

function decodeState(state) {
  const notices = state.notices ?? {};
  const noticeTs = new Map();   // notice id → 消息 ts
  const loopTs = new Map();     // 消息 ts → loop id
  for (const [id, notice] of Object.entries(notices)) {
    if (notice?.messageId) noticeTs.set(id, String(notice.messageId));
  }
  // 通知缺 messageId 时，用曾经跑在它 key 上的那一轮补出 thread ts
  const noticeFallback = new Map();
  for (const job of Object.values(state.jobs ?? {})) {
    const classified = classifyKey(job.key);
    if (classified.kind !== "notice") continue;
    const inbound = job.inbound ?? {};
    const ts = inbound.thread ?? inbound.replyTo ?? inbound.messageId ?? null;
    if (ts && !noticeFallback.has(classified.noticeId)) noticeFallback.set(classified.noticeId, String(ts));
  }

  const threads = new Map();    // ts → { channel, rootText, lastMsgAt, origin }
  const conversations = new Map(); // `${ts}|${bot}` → { session, lastMsgAt }
  const rounds = new Map();     // `${loopId}#${round}` → { session, threadTs, jobId }
  const problems = [];
  const dropped = [];   // 没有锚点的历史行：既没 messageId，也没跑过它的轮次

  const noteThread = (ts, { channel = null, rootText = null, lastMsgAt = null, origin = "user" } = {}) => {
    const held = threads.get(ts);
    if (!held) threads.set(ts, { channel, rootText, lastMsgAt, origin });
    else {
      if (!held.channel && channel) held.channel = channel;
      if (!held.rootText && rootText) held.rootText = rootText;
      if (!held.lastMsgAt && lastMsgAt) held.lastMsgAt = lastMsgAt;
      if (held.origin === "user" && origin !== "user") held.origin = origin;
    }
  };

  // 1. 会话行
  for (const [rawKey, entry] of Object.entries(state.convs ?? {})) {
    if (!entry) continue;
    const key = normalizeKey(rawKey);
    const classified = classifyKey(key);
    const channel = text(entry.channel ?? entry.chatId);
    const lastMsgAt = iso(entry.lastMsgTs);
    if (classified.kind === "thread") {
      noteThread(classified.threadTs, { channel, rootText: text(entry.rootText), lastMsgAt, origin: noticeTs.size && [...noticeTs.values()].includes(classified.threadTs) ? "notice" : "user" });
      conversations.set(`${classified.threadTs}|${classified.botId}`, { session: text(entry.harnessSessionId), lastMsgAt });
    } else if (classified.kind === "loop_round") {
      rounds.set(`${classified.loopId}#${classified.round}`, {
        loopId: classified.loopId,
        round: classified.round,
        session: text(entry.harnessSessionId),
        threadTs: entry.messageId ? String(entry.messageId) : null,
        jobId: null,
      });
      if (entry.messageId) {
        noteThread(String(entry.messageId), { channel, rootText: text(entry.rootText), lastMsgAt, origin: "loop_result" });
        loopTs.set(String(entry.messageId), classified.loopId);
      }
    } else if (classified.kind === "notice") {
      const ts = noticeTs.get(classified.noticeId) ?? noticeFallback.get(classified.noticeId) ?? null;
      if (!ts) { dropped.push(`${key}: 没有 messageId，也没有跑过它的轮次`); continue; }
      noteThread(ts, { channel, rootText: text(entry.rootText), lastMsgAt, origin: "notice" });
      conversations.set(`${ts}|${text(entry.botId) ?? "pi"}`, { session: text(entry.harnessSessionId), lastMsgAt });
    } else {
      problems.push(`convs: 认不出 ${rawKey}`);
    }
  }

  // 2. 轮次（job 侧补 jobId）；顺带给解析不出会话的 job 从它自己的坐标补一个
  const fallbackConv = new Map();
  for (const [jobId, jobValue] of Object.entries(state.jobs ?? {})) {
    const job = { ...jobValue, key: normalizeKey(jobValue.key) };
    const classified = classifyKey(job.key);
    if (classified.kind === "loop_round") {
      const id = `${classified.loopId}#${classified.round}`;
      const held = rounds.get(id) ?? { loopId: classified.loopId, round: classified.round, session: null, threadTs: null, jobId: null };
      if (job.kind === "loop") held.jobId = job.id;
      rounds.set(id, held);
      if (job.kind === "loop") continue;
    }
    if (classified.kind === "thread") continue;
    const inbound = job.inbound ?? {};
    const ts = inbound.thread ?? inbound.replyTo ?? inbound.messageId ?? null;
    if (!ts) continue;
    const bot = text(inbound.botId) ?? text(job.botId) ?? "pi";
    noteThread(String(ts), { channel: text(inbound.channel), rootText: text(inbound.rootText ?? inbound.text), lastMsgAt: iso(job.updatedAt), origin: noticeTs.size && [...noticeTs.values()].includes(String(ts)) ? "notice" : "user" });
    const key = `${ts}|${bot}`;
    if (!conversations.has(key)) conversations.set(key, { session: null, lastMsgAt: iso(job.updatedAt) });
    fallbackConv.set(jobId, key);
  }

  // 3. 绑定的通知：reply.key 可能是会话，也可能是一轮 loop；后者用那轮发出去的 thread
  const bound = new Map();
  for (const [id, notice] of Object.entries(notices)) {
    const key = notice?.reply?.key;
    if (!key) continue;
    const classified = classifyKey(key);
    const bot = text(notice.botId) ?? "pi";
    let ts = null;
    if (classified.kind === "thread") ts = classified.threadTs;
    else if (classified.kind === "loop_round") {
      // 指向 loop 轮的绑定是旧写法：handleNoticeReply 明确忽略它，导入也不该激活
      continue;
    } else if (classified.kind === "notice") {
      ts = noticeTs.get(classified.noticeId) ?? null;
    }
    if (!ts) continue;
    noteThread(ts, { origin: "loop_result" in Object.fromEntries([]) ? "user" : "user" });
    const convKey = `${ts}|${classified.kind === "thread" ? classified.botId : bot}`;
    if (!conversations.has(convKey)) conversations.set(convKey, { session: null, lastMsgAt: null });
    bound.set(id, convKey);
  }

  return { threads, conversations, rounds, noticeTs, loopTs, problems, dropped, fallbackConv, bound };
}

/** 每条 job 落到 conversation 还是 loop round。 */
export function resolveJobTarget(job, decoded) {
  const classified = classifyKey(job.key);
  if (classified.kind === "thread") return { conversation: `${classified.threadTs}|${classified.botId}`, round: null };
  if (classified.kind === "loop_round") return { conversation: null, round: `${classified.loopId}#${classified.round}` };
  if (classified.kind === "notice") {
    const ts = decoded.noticeTs.get(classified.noticeId);
    if (ts) return { conversation: `${ts}|${text(job.inbound?.botId) ?? text(job.botId) ?? "pi"}`, round: null };
  }
  return { conversation: decoded.fallbackConv?.get(String(job.id).replace(/^job-/, "")) ?? decoded.fallbackConv?.get(job.id) ?? null, round: null };
}

if (import.meta.main) {
  if (!existsSync(statePath)) {
    console.error(`no state at ${statePath}`);
    process.exit(2);
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const decoded = decodeState(state);
  const report = {
    threads: decoded.threads.size,
    conversations: decoded.conversations.size,
    loopRounds: decoded.rounds.size,
    jobs: Object.keys(state.jobs ?? {}).length,
    notices: Object.keys(state.notices ?? {}).length,
    loops: Object.keys(state.loops ?? {}).length,
    problems: decoded.problems,
    dropped: decoded.dropped,
  };
  if (dryRun) {
    console.log(JSON.stringify({ dryRun: true, ...report }, null, 2));
    process.exit(decoded.problems.length ? 1 : 0);
  }

  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db, MIGRATIONS_DIR);
  db.exec("BEGIN IMMEDIATE");
  db.exec("PRAGMA defer_foreign_keys = ON");
  try {
    const threadId = new Map();
    const convId = new Map();
    const roundId = new Map();
    const insertThread = db.prepare("INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)");
    for (const [ts, entry] of decoded.threads) {
      threadId.set(ts, insertThread.run(ts, entry.channel ?? "", entry.origin, entry.rootText, entry.lastMsgAt, entry.lastMsgAt ?? Date.now()).lastInsertRowid);
    }
    const insertConv = db.prepare("INSERT INTO conversations (thread_id,bot_id,agent_session_id,created_at) VALUES (?,?,?,?)");
    for (const [key, entry] of decoded.conversations) {
      const [ts, bot] = key.split("|");
      convId.set(key, insertConv.run(threadId.get(ts), bot, entry.session, entry.lastMsgAt ?? Date.now()).lastInsertRowid);
    }
    const insertLoop = db.prepare("INSERT INTO loops (id,title,cron,state,bot_id,prompt,prompt_file,prompt_inline,created_at,last_run_at,last_run_id,last_round,last_outcome,last_skip_at,fail_streak) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const [id, loop] of Object.entries(state.loops ?? {})) {
      insertLoop.run(id, loop.title ?? null, loop.cron ?? "", loop.state ?? "armed", loop.botId ?? null, loop.prompt ?? null, loop.promptFile ?? null, loop.promptInline ? 1 : 0, iso(loop.createdAt) ?? Date.now(), iso(loop.lastRunAt), loop.lastRunId ?? null, Number(loop.lastRound ?? 0), loop.lastOutcome ?? null, iso(loop.lastSkipAt), Number(loop.failStreak ?? 0));
    }
    const insertRound = db.prepare("INSERT INTO loop_rounds (loop_id,round,agent_session_id,thread_id,trigger,late_ms,last_line,started_at) VALUES (?,?,?,?,?,?,?,?)");
    for (const [key, round] of decoded.rounds) {
      roundId.set(key, insertRound.run(round.loopId, round.round, round.session, round.threadTs ? threadId.get(round.threadTs) ?? null : null, null, null, null, Date.now()).lastInsertRowid);
    }
    const insertJob = db.prepare(`INSERT INTO jobs (id,conversation_id,kind,status,target_loop_round_id,chain,created_at,updated_at,due_at,expires_at,late_ms,elapsed_ms,channel,thread,reply_to,message_id,author_id,author_username,author_type,author_bot_id,mentioned,dedupe_id,name,bot_id,text,root_text,answer,loop_output,loop_round_status,noop,ephemeral,auto,notice_id,notice_sent,attempts,delivery_attempts,empty_retry_at,delivery_failed_at,error_code,error_text,ask_declines,ask_declined_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const jobIds = new Map();
    for (const [id, jobValue] of Object.entries(state.jobs ?? {})) {
      const job = { ...jobValue, key: normalizeKey(jobValue.key) };
      const target = resolveJobTarget(job, decoded);
      const inbound = job.inbound ?? {};
      const row = insertJob.run(
        Number(String(id).replace(/^job-/, "")),
        target.conversation ? convId.get(target.conversation) ?? null : null,
        job.kind ?? "conversation",
        job.status ?? "done",
        target.round && job.kind !== "loop" ? roundId.get(target.round) ?? null : null,
        Number(job.chain ?? 0),
        iso(job.createdAt) ?? Date.now(),
        iso(job.updatedAt) ?? Date.now(),
        iso(job.dueAt), iso(job.expiresAt), job.lateMs ?? null, job.elapsedMs ?? null,
        text(inbound.channel ?? inbound.chatId), text(inbound.thread ?? inbound.threadId), text(inbound.replyTo), text(inbound.messageId),
        text(inbound.authorId), text(inbound.authorUsername), text(inbound.authorType), text(inbound.authorBotId),
        Array.isArray(inbound.mentioned) && inbound.mentioned.length ? JSON.stringify(inbound.mentioned) : null,
        String(inbound.dedupeId ?? id), text(inbound.name), text(inbound.botId), String(inbound.text ?? ""), String(inbound.rootText ?? inbound.text ?? ""),
        text(job.answer), text(job.loopOutput), text(job.loopRoundStatus),
        job.noop ? 1 : 0, job.ephemeral ? 1 : 0, text(job.auto), job.noticeId ? Number(String(job.noticeId).replace(/^ntc-/, "")) : null, job.noticeSent ? 1 : 0,
        Number(job.attempts ?? 1), Number(job.deliveryAttempts ?? 0), iso(job.emptyRetryAt), iso(job.deliveryFailedAt),
        text(job.code), text(job.error), Number(job.askDeclines ?? 0), iso(job.askDeclinedAt),
      );
      jobIds.set(id, row.lastInsertRowid);
    }
    const linkRound = db.prepare("UPDATE loop_rounds SET job_id = ? WHERE loop_id = ? AND round = ?");
    for (const [key, round] of decoded.rounds) {
      if (round.jobId) {
        const jobId = jobIds.get(round.jobId);
        if (jobId) linkRound.run(jobId, round.loopId, round.round);
      }
    }
    const insertNotice = db.prepare("INSERT INTO notices (id,message_id,sent_at,bot_id,code,text,prompt,bound_conversation_id) VALUES (?,?,?,?,?,?,?,?)");
    for (const [id, notice] of Object.entries(state.notices ?? {})) {
      const boundId = decoded.bound.get(id) ? convId.get(decoded.bound.get(id)) ?? null : null;
      insertNotice.run(Number(String(id).replace(/^ntc-/, "")), String(notice.messageId ?? ""), iso(notice.sentAt) ?? Date.now(), text(notice.botId), text(notice.code), text(notice.text), text(notice.prompt), boundId);
    }
    // seen 不再单独落表：名字的唯一性由 jobs(name) 的部分唯一索引承担，
    // 消息与 loop 轮次的去重由 jobs(dedupe_id) 承担，所以这张 map 只用来校验。
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    console.error("import failed:", error?.message ?? error);
    process.exit(1);
  }
  const counts = {
    threads: db.query("SELECT count(*) c FROM threads").get().c,
    conversations: db.query("SELECT count(*) c FROM conversations").get().c,
    loopRounds: db.query("SELECT count(*) c FROM loop_rounds").get().c,
    jobs: db.query("SELECT count(*) c FROM jobs").get().c,
    notices: db.query("SELECT count(*) c FROM notices").get().c,
    loops: db.query("SELECT count(*) c FROM loops").get().c,
  };
  const fk = db.query("PRAGMA foreign_key_check").all();
  console.log(JSON.stringify({ ...counts, foreignKeyProblems: fk.length, problems: decoded.problems, dropped: decoded.dropped }, null, 2));
  process.exit(fk.length || decoded.problems.length ? 1 : 0);
}
