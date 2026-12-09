#!/usr/bin/env bun
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { createConfig, PLATFORM } from "./config.mjs";
import { ensurePrivateDir } from "./shared/fs.mjs";
import { createLog } from "./shared/log.mjs";
import { createCore } from "./runtime/core.mjs";
import { acquireInstanceLock } from "./runtime/instance-lock.mjs";
import { createPlatform } from "./platforms/slack.mjs";
import { durationMs } from "./shared/duration.mjs";
import { DEFAULT_RESTART_UNIT, RESTART_HEALTH_MS, RESTART_SPAWN_MS, RESTART_WAIT_MS } from "./shared/limits.mjs";
import { readJson } from "./shared/json.mjs";
import { localStamp } from "./shared/time.mjs";
import { MAX_LOOPS, canonicalPromptPath, isLoopId, loopBotId, loopIdForSlug, validateBotId, validateLoopPromptSource, validateLoopTitle, validateSchedule, validateSlug } from "./loops/model.mjs";
import { loopDueAt } from "./loops/schedule.mjs";
import { validatePromptFile } from "./loops/prompt.mjs";
import { findRound, listRounds } from "./loops/history.mjs";
import { withHead } from "./notices/title.mjs";
import { resolveNoticeTarget } from "./notices/target.mjs";
import { messageText } from "./runtime/replies.mjs";
import { createSystemctl, executeRestart, spawnBackfill, spawnDetachedRestart } from "./restart/execute.mjs";
import { threadCommand } from "./threads/cli.mjs";
import { SOUL_MAX_BYTES, validateSoulContent, validateSoulName } from "./souls/model.mjs";

export const LOOP_ACTIONS = new Set(["create", "list", "show", "update", "pause", "resume", "delete", "run", "log", "show-run", "doctor"]);
export const JOB_ACTIONS = new Set(["cancel", "list", "redeliver", "restart"]);
export const SOUL_ACTIONS = new Set(["set", "list", "show", "delete", "load", "unload"]);
export const CONVERSATION_ACTIONS = new Set(["reload", "status"]);
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COMMAND_WAIT_MS = 20_000;
const COMMAND_POLL_MS = 500;

import { parseFamily, runMain } from "./command.mjs";
import { refuse } from "./shared/refuse.mjs";

export function jobCancelName(flags, positional) {
  if (typeof flags.name === "string") return flags.name;
  return positional[0] ?? "";
}

export async function readStdinText(limit = PROMPT_MAX_BYTES, stream = process.stdin) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    const room = limit + 1 - size;
    if (room <= 0) break;
    const slice = buf.subarray(0, room);
    chunks.push(slice);
    size += slice.length;
    if (size > limit) break;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), overflow: size > limit };
}

export function promptPath(config, name) {
  return join(config.userPromptsDir, "jobs", String(name), "prompt.md");
}

export async function sendCommand(config, command, { waitMs = COMMAND_WAIT_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const dir = ensurePrivateDir(config.commandDir());
  const file = join(dir, `${Date.now()}-${process.pid}.json`);
  const resultFile = `${file}.result`;
  writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...command })}\n`, { encoding: "utf8", mode: 0o600 });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && !existsSync(resultFile)) await sleep(COMMAND_POLL_MS);
  let result = null;
  if (existsSync(resultFile)) {
    try {
      result = JSON.parse(readFileSync(resultFile, "utf8"));
    } catch {}
    try {
      unlinkSync(resultFile);
    } catch {}
  }
  return { delivered: result !== null, result, file };
}

export function reportSent(sent, word) {
  const refused = sent?.result?.refused;
  if (refused) {
    process.stderr.write(`refused: ${refused}\n`);
    process.exitCode = 3;
    return false;
  }
  if (!sent?.delivered) {
    process.stdout.write("pending\n");
    process.exitCode = 1;
    return false;
  }
  process.stdout.write(`${word}\n`);
  process.exitCode = 0;
  return true;
}

export const PROMPT_MAX_BYTES = 8 * 1024;
export const DEFAULT_GRACE_MS = 6 * 3_600_000;

export { durationMs };

export function dueFrom(flags, nowMs = Date.now()) {
  if (typeof flags.at === "string") {
    const at = Date.parse(flags.at);
    return Number.isFinite(at) ? new Date(at).toISOString() : null;
  }
  if (flags.in !== undefined) {
    const ms = durationMs(flags.in, null);
    return ms === null ? null : new Date(nowMs + ms).toISOString();
  }
  return null;
}

export function precheckSchedule(stateFile, { key, name, prompt, taken = false } = {}) {
  if (!NAME_PATTERN.test(String(name ?? ""))) return "name-invalid";
  if (!prompt || !String(prompt).trim()) return "empty-prompt";
  if (Buffer.byteLength(String(prompt)) > PROMPT_MAX_BYTES) return "too-long";
  let state = null;
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return "no-state";
  }
  if (!state?.convs?.[key]) return "unknown-key";
  if (state.seen?.[name] || taken) return "name-taken";
  return null;
}

function firstLine(text) {
  return String(text ?? "").split("\n")[0].slice(0, 60);
}

export function findRedeliverable(stateFile, query) {
  let state = null;
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
  const jobs = Object.values(state?.jobs ?? {});
  const wanted = String(query ?? "").trim();
  if (!wanted) return null;
  const direct = state?.jobs?.[wanted];
  if (direct) return direct.answer ? direct : null;
  return jobs
    .filter((job) => job?.key === wanted && job.answer)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] ?? null;
}

/** Parse notice primary key; `ntc-N` is an alias for integer N. */
export function parseNoticeId(id) {
  const raw = String(id ?? "").trim();
  if (!raw) return null;
  const stripped = raw.replace(/^ntc-/i, "");
  const n = Number(stripped);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Prefer SQLite; fall back to legacy JSON snapshot only when the db is missing. */
export function readNotice(stateFile, id, stateDbFile = null) {
  const seq = parseNoticeId(id);
  if (seq == null) return null;
  if (stateDbFile && existsSync(stateDbFile)) {
    try {
      const db = new Database(stateDbFile, { readonly: true });
      try {
        const row = db.query("SELECT id, text, prompt FROM notices WHERE id = ?").get(seq);
        if (!row) return null;
        const text = row.text ?? "";
        const prompt = row.prompt ?? "";
        if (!String(text).trim() && !String(prompt).trim()) return null;
        return { id: String(row.id), text, prompt };
      } finally {
        db.close();
      }
    } catch {
      return null;
    }
  }
  let state = null;
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
  const notice = state?.notices?.[`ntc-${seq}`] ?? state?.notices?.[String(seq)] ?? state?.notices?.[String(id ?? "")];
  if (!notice) return null;
  return notice.text || notice.prompt ? { ...notice, id: String(seq) } : null;
}

export function listJobs(stateFile, key) {
  let state = null;
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return [];
  }
  return Object.values(state?.jobs ?? {})
    .filter((job) => job.status === "scheduled" || job.status === "running")
    .filter((job) => !key || job.key === key)
    .sort((a, b) => String(a.dueAt ?? "").localeCompare(String(b.dueAt ?? "")))
    .map((job) => `${job.status}\t${job.id}\t${job.key}\t${job.inbound?.name ?? "-"}\t${job.dueAt ?? "-"}\t${job.inbound?.promptFile ?? firstLine(job.inbound?.text)}`);
}

export function loopPromptFlags(flags) {
  const file = typeof flags["prompt-file"] === "string" ? flags["prompt-file"].trim() : "";
  const text = typeof flags.prompt === "string" ? flags.prompt.trim() : "";
  if (file && text) return { error: "prompt-source-ambiguous" };
  if (file) return { promptFile: resolve(file) };
  if (typeof flags.prompt === "string") return { prompt: text };
  return {};
}

/** Flags `notice emit` accepts; every other name is refused, not silently ignored. */
export const NOTICE_EMIT_FLAGS = new Set(["text", "title", "channel", "thread"]);

export function unknownNoticeFlag(flags, allowed = NOTICE_EMIT_FLAGS) {
  return Object.keys(flags ?? {}).find((name) => !allowed.has(name)) ?? null;
}

/**
 * `--text <text>` / `--text @file` / `--text -`. The last form reads stdin, which is
 * how a reporter pipes a long body without writing a temp file first.
 */
export async function readNoticeText(value, { stdin = process.stdin } = {}) {
  const spec = typeof value === "string" ? value : "";
  if (spec === "-") {
    const { text } = await readStdinText(Number.MAX_SAFE_INTEGER, stdin);
    return { text: text.trim() };
  }
  if (spec.startsWith("@")) {
    const file = spec.slice(1).trim();
    if (!file) return { error: "text-required" };
    try {
      return { text: readFileSync(file, "utf8").trim() };
    } catch {
      return { error: "text-file-unreadable" };
    }
  }
  return { text: spec.trim() };
}

/** `--content` 的三种形态与 notice 的 `--text` 相同；stdin 只读到上限就停。 */
async function readSoulContent(value, stdin) {
  if (typeof value === "string" && value === "-") {
    const { text, overflow } = await readStdinText(SOUL_MAX_BYTES + 1, stdin);
    return overflow ? { error: "content-too-long" } : { text: text.trim() };
  }
  return readNoticeText(value, { stdin });
}

export async function emitNotice(config, text, { title = "", group = "", channel = null, thread = null, code = "N9000", at = Date.now(), log = createLog() } = {}) {
  const head = messageText(code, at, title ? { title } : {});
  const sentAt = new Date(at).toISOString();
  const sent = await sendCommand(config, { op: "emit", head, text, group, channel, thread, at: sentAt }).catch((error) => {
    log("warn", "notice-command", String(error?.message ?? error));
    return { delivered: false };
  });
  if (sent.delivered) return { delivered: true };
  const adapter = createPlatform({ config, log });
  const posted = await adapter.postNotice(withHead(head, text), { group, channel, thread });
  return { delivered: false, messageId: posted?.messageId ?? null, channel: posted?.channel ?? null };
}

export function readLoops(file) {
  const state = readJson(file, null);
  return state?.loops ?? {};
}

/**
 * A bot id the slack table does not list is a typo, not a choice: the round
 * would run on the fallback worker and post under a bot that owns nothing. A
 * config without the section has no table to check against; the daemon refuses
 * to start on that anyway.
 */
export function unknownBotProblem(config, botId) {
  const section = config?.slack;
  const table = section && typeof section === "object" ? section.bots : null;
  if (!table || typeof table !== "object") return null;
  const ids = Object.keys(table);
  if (!ids.length) return null;
  return ids.includes(String(botId ?? "").trim()) ? null : "unknown-bot";
}

export function listLoopRows(config, { all = false, nowMs = Date.now(), loops: given = null } = {}) {
  const rows = [];
  for (const loop of Object.values(given ?? readLoops(config.stateFile()))) {
    if (!all && loop.state === "deleted") continue;
    const due = loopDueAt(loop);
    rows.push({
      id: loop.id,
      state: loop.state,
      schedule: `cron ${loop.cron ?? "-"}`,
      due,
      overMs: loop.state === "armed" && Number.isFinite(due) ? Math.max(0, nowMs - due) : 0,
      lastOutcome: loop.lastOutcome ?? "-",
      prompt: String(loop.promptFile ?? loop.prompt ?? ""),
    });
  }
  return rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function formatLoopRows(rows) {
  return rows.map((row) => {
    const due = Number.isFinite(row.due) ? localStamp(row.due) : "-";
    const late = row.overMs > 60_000 ? ` overdue ${Math.round(row.overMs / 60_000)}m` : "";
    return `${row.id}\t${row.state}\t${row.schedule}\t${due}${late}\t${row.lastOutcome}\t${firstLine(row.prompt)}`;
  });
}

export function doctorLoopRows(config, { loops: given = null } = {}) {
  const allowedWarnings = new Set(["legacy-id", "inline-prompt-allowed", "skip-recent"]);
  const rows = [];
  for (const loop of Object.values(given ?? readLoops(config.stateFile()))) {
    if (loop.state === "deleted") continue;
    const id = String(loop.id ?? "");
    const problems = [];
    if (!isLoopId(id)) problems.push("bad-loop-id");
    else if (/^loop-[a-z]+-\d+$/.test(id)) problems.push("legacy-id");
    if (loop.promptFile) {
      if (resolve(String(loop.promptFile)) !== resolve(canonicalPromptPath(config.configDir, id))) problems.push("prompt-file-not-canonical");
      const refused = validatePromptFile(loop.promptFile);
      if (refused) problems.push(refused);
    } else if (String(loop.prompt ?? "").trim()) {
      problems.push(loop.promptInline ? "inline-prompt-allowed" : "inline-prompt");
    } else {
      problems.push("empty-prompt");
    }
    if (validateSchedule({ cron: loop.cron })) problems.push("bad-schedule");
    const botRefused = unknownBotProblem(config, loopBotId(loop));
    if (botRefused) problems.push(botRefused);
    const skippedAt = Date.parse(loop.lastSkipAt ?? "");
    if (Number.isFinite(skippedAt) && Date.now() - skippedAt < 7 * 86_400_000) problems.push("skip-recent");
    const level = !problems.length ? "ok" : problems.every((item) => allowedWarnings.has(item)) ? "warn" : "fail";
    rows.push({ id, level, problems });
  }
  return rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function restartUnitFor(config) {
  const unit = config.options?.relay?.restart?.unit ?? DEFAULT_RESTART_UNIT;
  return String(unit).replace("%p", PLATFORM);
}

export function readRestartSlot(config) {
  const state = readJson(config.stateFile());
  return state?.restart ?? null;
}

// One request to the one daemon. A daemon that cannot take one is reported, not
// hidden: the restart path has no rollback.
export async function requestRestartAll(config, flags, deps = {}) {
  const dispatch = deps.sendCommand ?? sendCommand;
  const fallbackWait = deps.waitMs ?? RESTART_WAIT_MS;
  let ask = fallbackWait;
  if (flags.wait === "0") ask = 0;
  else if (flags.wait !== undefined) {
    ask = durationMs(flags.wait, null);
    if (ask === null || !Number.isFinite(ask)) {
      process.stderr.write("refused: wait-invalid\n");
      process.exitCode = 3;
      return { refused: "wait-invalid" };
    }
  }
  const by = process.env.AGENT_RELAY_CONVERSATION_ID || process.env.AGENT_RELAY_LOOP_ROUND_ID || "";
  const lines = [];
  let code = 0;
  let sent = null;
  try {
    sent = await dispatch(config, { op: "restart", waitMs: ask, reason: String(flags.reason ?? ""), by });
  } catch (error) {
    sent = { delivered: false };
  }
  if (sent?.result?.refused === "unknown-command") {
    // The daemon predates this verb (it is the one being upgraded): nothing to queue.
    const line = await restartDirectOrSkip(config, deps, "daemon too old for this verb");
    lines.push(`${PLATFORM}: ${line}`);
    code = Math.max(code, 1);
  } else if (sent?.result?.refused) {
    lines.push(`${PLATFORM}: refused: ${sent.result.refused}`);
    code = Math.max(code, 3);
  } else if (!sent?.delivered) {
    const line = await restartDirectOrSkip(config, deps);
    lines.push(`${PLATFORM}: ${line}`);
    code = Math.max(code, 1);
  } else {
    const { request, superseded } = sent.result;
    lines.push(superseded ? `${PLATFORM}: superseded (request ${request} replaced ${superseded})` : `${PLATFORM}: queued (request ${request})`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  process.exitCode = code;
  return { lines };
}

// No daemon answered: nothing is running that we could wait for, so restart the unit —
// detached, through the same executor, because this is exactly the first upgrade and the
// unit we restart may be the one this command is running on.
async function restartDirectOrSkip(config, deps = {}, reason = "daemon not running") {
  const systemctl = deps.systemctl ?? createSystemctl();
  const unit = restartUnitFor(config);
  const active = await systemctl("is-active", unit).catch(() => "");
  if (active !== "active") return `${reason}; unit not active, skipped`;
  const spawned = await spawnDetachedRestart({
    unit,
    request: 0,
    spawn: deps.spawn,
    log: deps.log ?? (() => {}),
    exitMs: deps.spawnMs ?? RESTART_SPAWN_MS,
  });
  return spawned ? `${reason}; restarted directly (detached)` : `${reason}; could not start the restart unit`;
}

export async function handleRestartCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("restart", rest);
  if (!parsed) return;
  return restartCommand(parsed, config, log, deps);
}

async function restartCommand({ verb, flags }, config, log, deps = {}) {
  const action = verb || "restart";
  if (flags.execute) {
    const unit = typeof flags.unit === "string" && flags.unit ? flags.unit : "";
    const request = Number(flags.request ?? 0) || 0;
    if (!unit) {
      process.stderr.write("refused: no-unit\n");
      process.exitCode = 3;
      return;
    }
    const systemctl = deps.systemctl ?? createSystemctl();
    const result = await executeRestart({
      unit,
      request,
      systemctl,
      healthMs: deps.healthMs ?? RESTART_HEALTH_MS,
      sleep: deps.sleep,
      log,
      backfill: deps.backfill ?? (() => spawnBackfill({ config, platform: PLATFORM, log })),
    });
    if (result.code === 0) {
      process.stdout.write(`restart ok (request ${request}, pid ${result.before} -> ${result.pid})\n`);
      process.exitCode = 0;
      return;
    }
    await emitNotice(config, "", { group: "system", code: "E6001", log }).catch((error) => log("warn", "restart-failed-notice", String(error?.message ?? error)));
    process.stderr.write(`restart failed (request ${request}): ${unit} is not active or MainPID did not change\n`);
    process.exitCode = 1;
    return;
  }
  if (action === "status") {
    const slot = readRestartSlot(config);
    let line = `${PLATFORM}: nothing pending`;
    if (slot) {
      const waited = slot.requestedAt ? Math.max(0, Math.round((Date.now() - Date.parse(slot.requestedAt)) / 60_000)) : 0;
      const deadline = slot.deadlineAt ? `deadline ${localStamp(Date.parse(slot.deadlineAt))}` : "no deadline";
      if (slot.status === "pending") line = `${PLATFORM}: request ${slot.seq} pending, ${waited} min waited, ${deadline}`;
      else if (slot.status === "stopping") line = `${PLATFORM}: request ${slot.seq} stopping, ${Math.round((Number(slot.waitedMs) || 0) / 60_000)} min waited`;
      else if (slot.status === "done") line = `${PLATFORM}: request ${slot.seq} done, ${Math.round((Number(slot.waitedMs) || 0) / 60_000)} min waited, ${Number(slot.finishedJobs) || 0} round(s) finished`;
      else line = `${PLATFORM}: request ${slot.seq} ${slot.status}`;
    }
    process.stdout.write(`${line}\n`);
    return;
  }
  if (action === "cancel") {
    const dispatch = deps.sendCommand ?? sendCommand;
    let code = 0;
    let line = "";
    let sent = null;
    try {
      sent = await dispatch(config, { op: "restart-cancel", by: process.env.AGENT_RELAY_CONVERSATION_ID || process.env.AGENT_RELAY_LOOP_ROUND_ID || "" });
    } catch (error) {
      sent = { delivered: false };
    }
    if (sent?.result?.refused === "unknown-command") {
      line = `${PLATFORM}: old daemon; nothing to cancel`;
      code = Math.max(code, 1);
    } else if (sent?.result?.refused === "nothing-pending") {
      line = `${PLATFORM}: nothing pending`;
    } else if (sent?.result?.refused) {
      line = `${PLATFORM}: refused: ${sent.result.refused}`;
      code = Math.max(code, 3);
    } else if (sent?.delivered) {
      line = `${PLATFORM}: cancelled (request ${sent.result.request ?? "-"})`;
    } else {
      line = `${PLATFORM}: daemon not running; nothing to cancel`;
      code = Math.max(code, 1);
    }
    process.stdout.write(`${line}\n`);
    process.exitCode = code;
    return;
  }
  if (action !== "restart") {
    refuse("unknown-verb");
    return;
  }
  await requestRestartAll(config, flags, deps);
}

export async function handleJobCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("job", rest);
  if (!parsed) return;
  return jobCommand(parsed, config, log, deps);
}

async function jobCommand({ verb, positional, flags }, config, log, deps = {}) {
  const dispatch = deps.sendCommand ?? sendCommand;
  if (!verb) return refuse("action-required");
  if (!JOB_ACTIONS.has(verb)) return refuse("unknown-verb");
  if (verb === "list") {
    const sent = await dispatch(config, { op: "list-jobs", key: typeof flags.key === "string" ? flags.key : null });
    const lines = sent?.rows ?? [];
    process.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  if (verb === "redeliver") {
    const target = typeof flags.key === "string" ? flags.key : positional[0] ?? "";
    if (!target) return refuse("target-required");
    const job = findRedeliverable(config.stateFile(), target);
    if (!job) {
      process.stderr.write("refused: nothing-to-redeliver\n");
      process.exitCode = 3;
      return;
    }
    const sent = await dispatch(config, { op: "redeliver", job: job.id, key: job.key });
    reportSent(sent, "redelivered");
    return;
  }
  const id = positional[0] ?? (typeof flags.job === "string" ? flags.job : "");
  if (!id) return refuse("missing-id");
  if (verb === "cancel") {
    const sent = await dispatch(config, { op: "cancel-job", job: id });
    reportSent(sent, "cancelled");
    return;
  }
  const text = positional.slice(1).join(" ").trim();
  const sent = await dispatch(config, { op: "restart-job", job: id, text });
  reportSent(sent, "restarted");
}

export async function handleScheduleCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("schedule", rest);
  if (!parsed) return;
  return scheduleCommand(parsed, config, log, deps);
}

async function scheduleCommand({ verb, positional, flags }, config, log, deps = {}) {
  const dispatch = deps.sendCommand ?? sendCommand;
  const env = deps.env ?? process.env;
  const action = verb || "create";
  const active = env.AGENT_RELAY_PLATFORM === PLATFORM;
  if (action === "list") {
    if (!active) return refuse("bad-platform");
    const sent = await dispatch(config, { op: "list-jobs", scheduledOnly: true });
    const lines = sent?.rows ?? [];
    process.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  if (action === "cancel") {
    const name = jobCancelName(flags, positional);
    if (!active) return refuse("bad-platform");
    if (!name) return refuse("name-required");
    const sent = await dispatch(config, { op: "cancel-schedule", name });
    reportSent(sent, "cancelled");
    return;
  }
  if (action !== "create") return refuse("unknown-verb");
  // 目标只从本轮 spawn 注入的 env 取：schedule 只给当前会话/轮回排，不接受 CLI 传别的 id
  const conversationId = Number.isFinite(Number(env.AGENT_RELAY_CONVERSATION_ID)) ? Number(env.AGENT_RELAY_CONVERSATION_ID) : null;
  const targetRoundId = Number.isFinite(Number(env.AGENT_RELAY_LOOP_ROUND_ID)) ? Number(env.AGENT_RELAY_LOOP_ROUND_ID) : null;
  const name = jobCancelName(flags, []);
  if (!active) return refuse("bad-platform");
  if (!conversationId && !targetRoundId) return refuse("missing-target");
  if (conversationId && targetRoundId) return refuse("two-targets");
  if (!name) return refuse("name-required");
  if (process.stdin.isTTY) {
    process.stderr.write("refused: stdin-is-tty\n");
    process.exitCode = 3;
    return;
  }
  const dueAt = dueFrom(flags);
  if ((flags.at !== undefined || flags.in !== undefined) && !dueAt) return refuse("bad-time");
  const stdin = await readStdinText();
  const prompt = stdin.text.trim();
  // 预检交给 daemon：CLI 不再读 state 文件
  const refused = stdin.overflow ? "too-long" : null;
  if (refused) {
    process.stderr.write(`refused: ${refused}\n`);
    process.exitCode = 3;
    return;
  }
  const sent = await dispatch(config, {
    op: "schedule",
    conversationId,
    targetRoundId,
    name,
    prompt,
    dueAt,
    join: flags.join === true || flags.join === "true",
    graceMs: durationMs(flags.grace, DEFAULT_GRACE_MS),
  });
  if (!reportSent(sent, `scheduled\t${promptPath(config, name)}`)) return;
}

async function serve(config, log) {
  ensurePrivateDir(config.configDir);
  ensurePrivateDir(config.logDir);
  // 库是真相：第一次启动前必须先把 JSON 导入，否则会从空库重新开始
  if (config.stateDb && !existsSync(config.stateDb())) {
    if (existsSync(config.stateFile())) {
      process.stderr.write(`state database missing: ${config.stateDb()}\nrun: bun scripts/migrate-state-sqlite.mjs\n`);
      process.exit(1);
    }
  }
  const lock = acquireInstanceLock({ dir: config.configDir });
  if (!lock) {
    log("error", "serve-lock", `another instance already serves ${PLATFORM} (${config.configDir})`);
    process.exit(1);
  }
  const release = () => lock.release();
  /**
   * The signal handlers and `exit` both flush this process's coalescing window: a
   * restart must never come back to a snapshot older than what was already delivered.
   */
  let core = null;
  const shutdown = () => {
    core?.flushState?.();
    release();
  };
  process.on("exit", shutdown);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      shutdown();
      process.exit(0);
    });
  }
  const adapter = createPlatform({ config, log });
  core = createCore({ adapter, config });
  core.pruneLogs();
  setInterval(() => core.pruneLogs(), 86_400_000).unref();
  const tick = () =>
    core.drainCommands()
      .then(() => core.checkRestart())
      .then(() => core.startDueJobs())
      .then(() => core.startDueDeliveries())
      .then(() => core.startDueLoops())
      .catch((error) => log("error", "command", String(error?.stack ?? error)));
  let booted = false;
  const boot = async () => {
    if (booted) return;
    booted = true;
    setInterval(tick, 15_000).unref();
    try {
      await core.recover();
    } catch (error) {
      log("error", "recover", String(error?.stack ?? error));
    }
    tick();
  };
  await adapter.start({
    onMessage: (inbound) => core.handle(inbound),
    onReady: () => {
      core.onReady().catch((error) => log("error", "boot-notice", String(error?.stack ?? error)));
      boot().catch((error) => log("error", "boot", String(error?.stack ?? error)));
    },
    core,
  });
}

export async function handleLoopCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("loop", rest);
  if (!parsed) return;
  return loopCommand(parsed, config, log, deps);
}

export async function handleSoulCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("soul", rest);
  if (!parsed) return;
  return soulCommand(parsed, config, log, deps);
}

export async function handleConversationCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("conversation", rest);
  if (!parsed) return;
  return conversationCommand(parsed, config, log, deps);
}

/** 有 daemon 时问它要 loops（库是真相）；没有就退回状态文件，单测与离线诊断都还用得上。 */
async function liveLoops(config, dispatch) {
  try {
    const sent = await dispatch(config, { op: "loop-list" });
    const loops = sent?.loops ?? sent?.result?.loops ?? null;
    if (loops && typeof loops === "object") return loops;
  } catch {}
  return readLoops(config.stateFile());
}

async function loopCommand({ verb, positional, flags }, config, log, deps = {}) {
  const id = positional[0] ?? "";
  if (!verb) return refuse("action-required");
  if (!LOOP_ACTIONS.has(verb)) return refuse("unknown-verb");
  const dispatch = deps.sendCommand ?? sendCommand;
  const send = async (command) => {
    const sent = await dispatch(config, command);
    reportSent(sent, "delivered");
  };
  if (verb === "list") {
    const rows = listLoopRows(config, { all: Boolean(flags.all), loops: await liveLoops(config, dispatch) });
    const lines = formatLoopRows(rows);
    process.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  if (verb === "log") {
    const limit = Number(flags.limit ?? 20);
    const rounds = listRounds(config.loopHistoryDir, id, { limit: Number.isFinite(limit) ? limit : 20 });
    const lines = rounds.map(
      (round) => `${round.runId}\t${localStamp(Date.parse(round.at))}\t${round.trigger}\t${round.outcome}\t${round.error ?? ""}`.trimEnd(),
    );
    process.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  if (verb === "show-run") {
    const round = findRound(config.loopHistoryDir, id);
    if (!round) {
      refuse("not-found");
      return;
    }
    process.stdout.write(`${round.runId}\t${round.trigger}\t${round.outcome}\t${round.messageId ?? "-"}\t${round.bot ?? "-"}\n${round.output ?? ""}\n`);
    return;
  }
  if (verb === "doctor") {
    const rows = doctorLoopRows(config, { loops: await liveLoops(config, dispatch) });
    const lines = rows.map((row) => `${row.id}\t${row.level}\t${row.problems.join(",") || "-"}`);
    process.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    process.exitCode = rows.some((row) => row.level === "fail") ? 3 : 0;
    return;
  }
  if (verb === "create" || verb === "update") {
    if (flags.thread !== undefined || flags["no-thread"] !== undefined) {
      refuse("thread-flag-removed");
      return;
    }
  }
  if (verb === "create") {
    const loops = await liveLoops(config, dispatch);
    const source = loopPromptFlags(flags);
    if (source.error) {
      refuse(source.error);
      return;
    }
    const slug = typeof flags.slug === "string" ? flags.slug.trim() : "";
    const allowInline = Boolean(flags["allow-inline"]);
    if (flags.every !== undefined || flags.at !== undefined) {
      refuse("cron-required");
      return;
    }
    const cron = typeof flags.cron === "string" ? flags.cron : null;
    const id = loopIdForSlug(slug);
    const title = typeof flags.title === "string" ? flags.title.trim() : null;
    const botId = typeof flags.bot === "string" ? flags.bot.trim() : "";
    const refused =
      validateSchedule({ cron }) ??
      (slug ? validateSlug(slug) : "slug-required") ??
      validateBotId(botId) ??
      unknownBotProblem(config, botId) ??
      validateLoopTitle(title) ??
      validateLoopPromptSource({ id, prompt: source.prompt, promptFile: source.promptFile, configDir: config.configDir, allowInline });
    if (refused) {
      refuse(refused);
      return;
    }
    const active = Object.values(loops).filter((loop) => loop.state !== "deleted").length;
    if (active >= MAX_LOOPS) {
      refuse("too-many-loops");
      return;
    }
    await send(
      {
        op: "loop-create",
        id,
        prompt: source.prompt ?? "",
        promptFile: source.promptFile ?? null,
        promptInline: !source.promptFile && Boolean(source.prompt),
        cron,
        title,
        botId,
        createdBy: process.env.AGENT_RELAY_CONVERSATION_ID || process.env.AGENT_RELAY_LOOP_ROUND_ID || null,
      },
    );
    return;
  }
  if (!id) {
    refuse("missing-id");
    return;
  }
  if (!isLoopId(id)) {
    refuse("bad-loop-id");
    return;
  }
  const target = (await liveLoops(config, dispatch))[id];
  if (!target || target.state === "deleted") {
    refuse("not-found");
    return;
  }
  if (verb === "show") {
    process.stdout.write(
      [
        `id: ${target.id}`,
        `state: ${target.state}`,
        `bot: ${target.botId ?? "pi"}`,
        `schedule: cron ${target.cron ?? "-"}`,
        `due: ${Number.isFinite(loopDueAt(target)) ? localStamp(loopDueAt(target)) : "-"}`,
        `rounds: ${target.lastRound ?? 0}  last: ${target.lastOutcome ?? "-"}  streak: ${target.failStreak ?? 0}`,
        ...(Number.isFinite(Date.parse(target.lastSkipAt ?? "")) ? [`skipped: ${localStamp(Date.parse(target.lastSkipAt))}`] : []),
        ...(target.promptFile ? [`prompt-file: ${target.promptFile}`] : [`prompt:`, target.prompt]),
        "",
      ].join("\n"),
    );
    return;
  }
  if (verb === "run") {
    await send({ op: "loop-run", id });
    return;
  }
  if (verb === "pause" || verb === "resume" || verb === "delete") {
    const state = verb === "pause" ? "paused" : verb === "resume" ? "armed" : "deleted";
    await send({ op: "loop-state", id, state });
    return;
  }
  if (verb === "update") {
    const command = { op: "loop-update", id };
    if (flags.every !== undefined || flags.at !== undefined) {
      refuse("cron-required");
      return;
    }
    if (flags.cron !== undefined) {
      const cron = typeof flags.cron === "string" ? flags.cron : null;
      const refused = validateSchedule({ cron });
      if (refused) {
        refuse(refused);
        return;
      }
      command.cron = cron;
    }
    if (flags.bot !== undefined) {
      const botId = String(flags.bot ?? "").trim();
      const refused = validateBotId(botId) ?? unknownBotProblem(config, botId);
      if (refused) {
        refuse(refused);
        return;
      }
      command.botId = botId;
    }
    if (flags.prompt !== undefined || flags["prompt-file"] !== undefined) {
      const source = loopPromptFlags(flags);
      if (source.error) {
        refuse(source.error);
        return;
      }
      const refused = validateLoopPromptSource({
        id,
        prompt: source.prompt,
        promptFile: source.promptFile,
        configDir: config.configDir,
        allowInline: Boolean(flags["allow-inline"]),
      });
      if (refused) {
        refuse(refused);
        return;
      }
      command.prompt = source.prompt ?? "";
      command.promptFile = source.promptFile ?? null;
      command.promptInline = !source.promptFile && Boolean(source.prompt);
    }
    if (flags.title !== undefined) {
      const title = String(flags.title).trim();
      const refused = validateLoopTitle(title);
      if (refused) {
        refuse(refused);
        return;
      }
      command.title = title;
    }
    await send(command);
    return;
  }
  refuse("unknown-verb");
}

async function noticeCommand({ verb, positional, flags }, config, log) {
  if (verb === "get") {
    const unknown = unknownNoticeFlag(flags, new Set());
    const id = positional[0] ?? "";
    if (unknown) return refuse(`unknown-flag --${unknown}`);
    if (!id) return refuse("notice-id-required");
    const notice = readNotice(config.stateFile(), id, typeof config.stateDb === "function" ? config.stateDb() : config.stateDb);
    if (!notice) return refuse("no-payload");
    const body = String(notice.text ?? "").trim();
    const prompt = String(notice.prompt ?? "").trim();
    process.stdout.write([body, prompt].filter(Boolean).join("\n\n---\n\n") + "\n");
    return;
  }
  if (verb !== "emit") return refuse("unknown-verb");
  const unknown = unknownNoticeFlag(flags);
  if (unknown) return refuse(`unknown-flag --${unknown}`);
  const title = typeof flags.title === "string" ? flags.title.trim() : "";
  const channel = typeof flags.channel === "string" ? flags.channel.trim() : "";
  const thread = typeof flags.thread === "string" ? flags.thread.trim() : "";
  const { text, error } = await readNoticeText(flags.text);
  if (error || !text) return refuse(error ?? "text-required");
  const target = resolveNoticeTarget(config, { channel, thread, state: readJson(config.stateFile(), null) });
  if (target.refused) return refuse(target.refused);
  const result = await emitNotice(config, text, {
    title,
    group: target.group ?? "",
    channel: target.channel ?? null,
    thread: thread || null,
    log,
  });
  process.stdout.write(`${result.delivered ? "delivered" : `sent ${result.messageId ? 1 : 0}`}\n`);
}

async function soulCommand({ verb, positional, flags }, config, log, deps = {}) {
  const dispatch = deps.sendCommand ?? sendCommand;
  const env = deps.env ?? process.env;
  const stdin = deps.stdin ?? process.stdin;
  if (!verb) return refuse("action-required");
  if (!SOUL_ACTIONS.has(verb)) return refuse("unknown-verb");
  const conversationId = Number(env.AGENT_RELAY_CONVERSATION_ID);
  const hasConversation = Number.isFinite(conversationId) && conversationId > 0;
  const inRound = Number.isFinite(Number(env.AGENT_RELAY_LOOP_ROUND_ID));
  const name = String(verb === "set" ? (flags.name ?? "") : (positional[0] ?? "")).trim();
  const wantsWrite = verb === "set" || verb === "delete";
  if (wantsWrite) {
    // 写操作的门闩：轮次里看这一轮是谁触发的，终端里看 stdin 是不是 TTY。
    // 没有 TTY 也没有轮次身份（例如 `env -u …` 的子进程）一律当 bot 处理；loop 轮
    // 没有会话，也就不存在「人触发的这一轮」。
    if (inRound) return refuse("human-only");
    if (!hasConversation && !stdin.isTTY) return refuse("human-only");
    const invalid = validateSoulName(name);
    if (invalid) return refuse(invalid);
  }
  if (verb === "set") {
    const { text, error } = await readSoulContent(flags.content, stdin);
    if (error) return refuse(error);
    const invalid = validateSoulContent(text);
    if (invalid) return refuse(invalid);
    const sent = await dispatch(config, {
      op: "soul-set", name, content: text,
      conversationId: hasConversation ? conversationId : null,
      terminal: !hasConversation,
    });
    return reportSent(sent, "saved");
  }
  if (verb === "list") {
    const sent = await dispatch(config, { op: "soul-list", conversationId: hasConversation ? conversationId : null });
    const payload = sent?.result ?? null;
    if (payload?.refused) return refuse(payload.refused);
    if (!sent?.delivered) {
      process.stdout.write("pending\n");
      process.exitCode = 1;
      return;
    }
    const lines = (payload?.rows ?? []).map((row) => `${row.name}\t${row.bytes}B\t${row.edited}\t${row.active ? "active" : "-"}`);
    process.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  if (verb === "show") {
    if (!name) return refuse("name-required");
    const sent = await dispatch(config, { op: "soul-show", name });
    const payload = sent?.result ?? null;
    if (payload?.refused) return refuse(payload.refused);
    if (!sent?.delivered) {
      process.stdout.write("pending\n");
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${JSON.stringify({ ok: true, name: payload?.name ?? name, content: payload?.content ?? "" })}\n`);
    return;
  }
  if (verb === "delete") {
    const sent = await dispatch(config, { op: "soul-delete", name, conversationId: hasConversation ? conversationId : null, terminal: !hasConversation });
    return reportSent(sent, "deleted");
  }
  // load / unload 只对当前会话有意义：没有会话就没有可绑定的地址。
  if (!hasConversation || inRound) return refuse("not-in-turn");
  if (verb === "load") {
    if (!name) return refuse("name-required");
    const sent = await dispatch(config, { op: "soul-load", name, conversationId });
    const payload = sent?.result ?? null;
    if (payload?.refused) return refuse(payload.refused);
    if (!sent?.delivered) {
      process.stdout.write("pending\n");
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${JSON.stringify({ ok: true, name: payload?.name ?? name, content: payload?.content ?? "", active: true, reset: Boolean(payload?.reset) })}\n`);
    return;
  }
  const sent = await dispatch(config, { op: "soul-unload", conversationId });
  return reportSent(sent, "unloaded");
}

/**
 * `conversation reload` / `conversation status`。作用对象只有一条会话，所以这里没有
 * 终端模式：没有会话就没有可重载的东西，也没有可读的行。谁能重载由 daemon 那一侧
 * 再验一次（这一轮是不是人触发的），CLI 的门闩只证明「它带着某一轮的 id」。
 */
async function conversationCommand({ verb }, config, log, deps = {}) {
  const dispatch = deps.sendCommand ?? sendCommand;
  const env = deps.env ?? process.env;
  if (!verb) return refuse("action-required");
  if (!CONVERSATION_ACTIONS.has(verb)) return refuse("unknown-verb");
  const conversationId = Number(env.AGENT_RELAY_CONVERSATION_ID);
  if (!Number.isFinite(conversationId) || conversationId <= 0) return refuse("not-in-turn");
  const sent = await dispatch(config, { op: verb === "reload" ? "conversation-reload" : "conversation-status", conversationId });
  const payload = sent?.result ?? null;
  if (payload?.refused) return refuse(payload.refused);
  if (!sent?.delivered) {
    process.stdout.write("pending\n");
    process.exitCode = 1;
    return;
  }
  const conversation = payload?.conversation ?? conversationId;
  if (verb === "reload") {
    process.stdout.write(
      `${JSON.stringify({ ok: true, conversation, session: payload?.session ?? null, takesEffect: payload?.takesEffect ?? "next-message" })}\n`,
    );
    return;
  }
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      conversation,
      agent_session_id: payload?.agent_session_id ?? null,
      reset_pending: Boolean(payload?.reset_pending),
      soul: payload?.soul ?? null,
    })}\n`,
  );
}

// The tombstone stays: an older prompt told agents to run `agent-relay stall`, and a
// wrong command should point at the right one.
function stallCommand() {
  process.stderr.write("refused: unknown-command\n");
  process.stderr.write("用 `agent-relay job cancel <id>` 终止、`agent-relay job restart <id>` 重启\n");
  process.exitCode = 3;
}

export async function main(argv = process.argv.slice(2)) {
  const log = createLog();
  const config = createConfig();
  await runMain(argv, {
    serve: async () => {
      await serve(config, log);
    },
    stall: stallCommand,
    job: (parsed) => jobCommand(parsed, config, log),
    schedule: (parsed) => scheduleCommand(parsed, config, log),
    loop: (parsed) => loopCommand(parsed, config, log),
    restart: (parsed) => restartCommand(parsed, config, log),
    thread: (parsed) => threadCommand(parsed, config, log),
    notice: (parsed) => noticeCommand(parsed, config, log),
    soul: (parsed) => soulCommand(parsed, config, log),
    conversation: (parsed) => conversationCommand(parsed, config, log),
  });
}

if (import.meta.main) {
  main().catch((error) => {
    createLog()("error", "fatal", String(error?.stack ?? error));
    process.exit(1);
  });
}
