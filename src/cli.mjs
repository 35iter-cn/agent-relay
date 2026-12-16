#!/usr/bin/env bun
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn as spawnProcess } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { createConfig, MIGRATE_STATE_COMMAND, PLATFORM } from "./config.mjs";
import { ensurePrivateDir } from "./shared/fs.mjs";
import { createLog } from "./shared/log.mjs";
import { createCore } from "./runtime/core.mjs";
import { acquireInstanceLock, isProcessAlive, readLock, waitLockGone, waitForLock } from "./runtime/instance-lock.mjs";
import { createPlatform } from "./platforms/slack.mjs";
import { durationMs } from "./shared/duration.mjs";
import { RESTART_WAIT_MS } from "./shared/limits.mjs";
import { localStamp } from "./shared/time.mjs";
import { MAX_LOOPS, canonicalPromptPath, isLoopId, loopBotId, loopIdForSlug, validateBotId, validateLoopPromptSource, validateLoopTitle, validateSchedule, validateSlug } from "./loops/model.mjs";
import { loopDueAt } from "./loops/schedule.mjs";
import { validatePromptFile } from "./loops/prompt.mjs";
import { findRound, listRounds } from "./loops/history.mjs";
import { withHead } from "./notices/title.mjs";
import { looksLikeChannelId, noticeGroups, resolveNoticeTarget } from "./notices/target.mjs";
import { messageText } from "./runtime/replies.mjs";
import { serviceFor } from "./service/index.mjs";
import { selfCommand } from "./shared/self.mjs";
import { threadCommand } from "./threads/cli.mjs";
import { SOUL_MAX_BYTES, validateSoulContent, validateSoulName } from "./souls/model.mjs";

export const LOOP_ACTIONS = new Set(["create", "list", "show", "update", "pause", "resume", "delete", "run", "log", "show-run", "doctor"]);
export const JOB_ACTIONS = new Set(["cancel", "list", "redeliver", "restart"]);
export const SOUL_ACTIONS = new Set(["set", "list", "show", "delete", "load", "unload"]);
export const CONVERSATION_ACTIONS = new Set(["reload", "status"]);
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

/**
 * What the daemon said, or null when it did not answer. Every command handler reads the
 * payload from here: `sendCommand` returns `{delivered, result, file}`, and the fields a
 * command produces live inside `result` — a handler that reads `sent.rows` finds nothing
 * and reports success anyway.
 */
export function payloadOf(sent) {
  return sent?.result ?? null;
}

/**
 * The one place a command result becomes an exit code. `refused` is the daemon's own
 * word for "I did not do it"; an `ok: false` without one is the same fact under a
 * different shape, and neither may be printed as success.
 */
export function reportSent(sent, word) {
  const payload = payloadOf(sent);
  const refused = payload?.refused ?? (payload && payload.ok === false ? "failed" : null);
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
  const text = typeof word === "function" ? word(payload) : word;
  process.stdout.write(`${text}\n`);
  process.exitCode = 0;
  return true;
}

/** A read command: print the daemon's rows, or say honestly why there are none. */
export function reportRows(sent) {
  const payload = payloadOf(sent);
  if (payload?.refused) {
    process.stderr.write(`refused: ${payload.refused}\n`);
    process.exitCode = 3;
    return false;
  }
  if (!sent?.delivered) {
    process.stdout.write("pending\n");
    process.exitCode = 1;
    return false;
  }
  const lines = payload?.rows ?? [];
  if (!Array.isArray(lines)) {
    process.stderr.write("refused: bad-result\n");
    process.exitCode = 3;
    return false;
  }
  process.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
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

function firstLine(text) {
  return String(text ?? "").split("\n")[0].slice(0, 60);
}

/** Parse notice primary key; `ntc-N` is an alias for integer N. */
export function parseNoticeId(id) {
  const raw = String(id ?? "").trim();
  if (!raw) return null;
  const stripped = raw.replace(/^ntc-/i, "");
  const n = Number(stripped);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * A notice body lives in the SQLite notices table now; the JSON snapshot stopped being
 * written when the daemon moved to the database, so there is nothing to fall back to.
 * A missing database is reported as such instead of as "this notice has no body".
 */
export function readNotice(stateDbFile, id) {
  const seq = parseNoticeId(id);
  if (seq == null) return { error: "notice-id-invalid" };
  if (!stateDbFile || !existsSync(stateDbFile)) return { error: "no-state-db" };
  try {
    const db = new Database(stateDbFile, { readonly: true });
    try {
      const row = db.query("SELECT id, text, prompt FROM notices WHERE id = ?").get(seq);
      if (!row) return { notice: null };
      const text = row.text ?? "";
      const prompt = row.prompt ?? "";
      if (!String(text).trim() && !String(prompt).trim()) return { notice: null };
      return { notice: { id: String(row.id), text, prompt } };
    } finally {
      db.close();
    }
  } catch {
    return { error: "state-db-unreadable" };
  }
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

export async function emitNotice(config, text, { title = "", group = "", channel = null, thread = null, code = "N9000", at = Date.now(), log = createLog(), adapter = null, dispatch = sendCommand } = {}) {
  const head = messageText(code, at, title ? { title } : {});
  const sentAt = new Date(at).toISOString();
  const sent = await dispatch(config, { op: "emit", head, text, group, channel, thread, at: sentAt }).catch((error) => {
    log("warn", "notice-command", String(error?.message ?? error));
    return { delivered: false };
  });
  // A refusal is the daemon saying it did not post: posting it here anyway would send
  // the notice the daemon just rejected.
  if (sent?.result?.refused) return { delivered: false, refused: sent.result.refused };
  if (sent?.result?.ok === false) return { delivered: false, refused: "failed" };
  if (sent?.delivered) return { delivered: true };
  // No daemon: resolve the target from config and the thread cache, then post it
  // directly. There is no state document to consult — the daemon owns that.
  const target = resolveNoticeTarget(config, { channel: channel || group || "", thread: thread ?? "", state: null });
  if (target.refused) return { delivered: false, refused: target.refused };
  const poster = adapter ?? createPlatform({ config, log });
  const posted = await poster.postNotice(withHead(head, text), { group: target.group ?? "", channel: target.channel ?? null, thread });
  return { delivered: false, messageId: posted?.messageId ?? null, channel: posted?.channel ?? null };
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

export function listLoopRows(config, { all = false, nowMs = Date.now(), loops = {} } = {}) {
  const rows = [];
  for (const loop of Object.values(loops ?? {})) {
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
      promptFile: Boolean(loop.promptFile),
    });
  }
  return rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function formatLoopRows(rows) {
  return rows.map((row) => {
    const due = Number.isFinite(row.due) ? localStamp(row.due) : "-";
    const late = row.overMs > 60_000 ? ` overdue ${Math.round(row.overMs / 60_000)}m` : "";
    const prompt = row.promptFile ? row.prompt : firstLine(row.prompt);
    return `${row.id}\t${row.state}\t${row.schedule}\t${due}${late}\t${row.lastOutcome}\t${prompt}`;
  });
}

export function doctorLoopRows(config, { loops = {} } = {}) {
  const allowedWarnings = new Set(["legacy-id", "inline-prompt-allowed", "skip-recent"]);
  const rows = [];
  for (const loop of Object.values(loops ?? {})) {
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

/**
 * One restart slot, rendered for `restart status`. The slot comes from the daemon;
 * a CLI that reads the state document sees a snapshot that stopped moving.
 */
export function formatRestartSlot(slot, nowMs = Date.now()) {
  if (!slot) return `${PLATFORM}: nothing pending`;
  const seq = slot.seq;
  if (slot.status === "pending") {
    const waited = slot.requestedAt ? Math.max(0, Math.round((nowMs - Date.parse(slot.requestedAt)) / 60_000)) : 0;
    const deadline = slot.deadlineAt ? `deadline ${localStamp(Date.parse(slot.deadlineAt))}` : "no deadline";
    return `${PLATFORM}: request ${seq} pending, ${waited} min waited, ${deadline}`;
  }
  if (slot.status === "stopping") return `${PLATFORM}: request ${seq} stopping, ${Math.round((Number(slot.waitedMs) || 0) / 60_000)} min waited`;
  if (slot.status === "done") {
    return `${PLATFORM}: request ${seq} done, ${Math.round((Number(slot.waitedMs) || 0) / 60_000)} min waited, ${Number(slot.finishedJobs) || 0} round(s) finished`;
  }
  return `${PLATFORM}: request ${seq} ${slot.status}`;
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
  if (!flags["no-trigger"]) {
    const svc = deps.service ?? serviceFor(config, deps);
    const status = await svc.status();
    if (!status.installed) {
      const line = "refused: no-supervisor — nothing would pull the daemon back after it exits 75";
      lines.push(`${PLATFORM}: ${line}`);
      process.stdout.write(`${lines.join("\n")}\n`);
      process.stderr.write("run: agent-relay service install, or `agent-relay up` to start one without a trigger; --no-trigger when something else supervises this process\n");
      process.exitCode = 3;
      return { lines, refused: "no-supervisor" };
    }
  }
  let sent = null;
  try {
    sent = await dispatch(config, { op: "restart", waitMs: ask, reason: String(flags.reason ?? ""), by });
  } catch (error) {
    sent = { delivered: false };
  }
  if (sent?.result?.refused === "unknown-command") {
    // The daemon predates this verb (it is the one being upgraded): nothing to queue.
    const line = await restartServiceOrSay(config, deps, "daemon too old for this verb");
    lines.push(`${PLATFORM}: ${line}`);
    code = Math.max(code, 1);
  } else if (sent?.result?.refused) {
    lines.push(`${PLATFORM}: refused: ${sent.result.refused}`);
    code = Math.max(code, 3);
  } else if (!sent?.delivered) {
    const line = await startServiceOrSay(config, deps);
    lines.push(`${PLATFORM}: ${line}`);
    code = Math.max(code, 1);
  } else if (sent.result?.ok === false) {
    lines.push(`${PLATFORM}: refused: ${sent.result.refused ?? "failed"}`);
    code = Math.max(code, 3);
  } else {
    const { request, superseded } = sent.result;
    lines.push(superseded ? `${PLATFORM}: superseded (request ${request} replaced ${superseded})` : `${PLATFORM}: queued (request ${request})`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  process.exitCode = code;
  return { lines };
}

// No daemon answered: nothing is running that we could wait for. Start the
// supervisor's service when there is one; without one there is nothing to start,
// and `up` is the command that detaches a serve of its own.
async function startServiceOrSay(config, deps = {}, reason = "daemon not running") {
  const svc = deps.service ?? serviceFor(config);
  const status = await svc.status();
  if (!status.installed) return `${reason}; no service installed — run \`agent-relay up\``;
  const started = await svc.start();
  return started.ok ? `${reason}; service started` : `${reason}; service start failed: ${started.error}`;
}

// A daemon that answers but predates the verb is the one being upgraded: it cannot
// drain, so the service is stopped and started — the forced restart the old unit
// path performed, minus the transient unit and the health check.
async function restartServiceOrSay(config, deps = {}, reason = "daemon too old for this verb") {
  const svc = deps.service ?? serviceFor(config);
  const status = await svc.status();
  if (!status.installed) return `${reason}; no service installed — upgrade the package, then \`agent-relay up\``;
  const stopped = await svc.stop();
  if (!stopped.ok) return `${reason}; service stop failed: ${stopped.error}`;
  const started = await svc.start();
  return started.ok ? `${reason}; service restarted` : `${reason}; service start failed: ${started.error}`;
}

export async function handleRestartCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("restart", rest);
  if (!parsed) return;
  return restartCommand(parsed, config, log, deps);
}

async function restartCommand({ verb, flags }, config, log, deps = {}) {
  const action = verb || "restart";
  if (action === "status") {
    // The slot is the daemon's: asking the state document answers with a snapshot that
    // stopped being written when the state moved into SQLite.
    const dispatch = deps.sendCommand ?? sendCommand;
    let sent = null;
    try {
      sent = await dispatch(config, { op: "restart-status" });
    } catch (error) {
      sent = { delivered: false };
    }
    if (sent?.result?.refused) {
      process.stderr.write(`refused: ${sent.result.refused}\n`);
      process.exitCode = 3;
      return;
    }
    if (!sent?.delivered) {
      process.stdout.write(`${PLATFORM}: daemon not running; no restart to report\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${formatRestartSlot(sent.result?.restart ?? null, deps.nowMs ?? Date.now())}\n`);
    process.exitCode = 0;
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
    } else if (sent?.result?.ok === false) {
      line = `${PLATFORM}: refused: ${sent.result.refused ?? "failed"}`;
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

// ── up / down / status: the daemon's own lifecycle, without a supervisor's shell ──

const UP_WAIT_MS = 10_000;
const DOWN_WAIT_MS = 10_000;
const KILL_WAIT_MS = 5_000;

function serviceLine(status) {
  if (status.kind === "none") return "service: none installed";
  const installed = status.installed ? "installed" : "not installed";
  const line = `service: ${status.kind}, ${installed}${status.installed ? `, ${status.active ? "active" : "inactive"}` : ""}`;
  const legacy = Array.isArray(status.legacy) ? status.legacy : [];
  if (!legacy.length) return line;
  return `${line}\nlegacy unit still enabled: ${legacy.join(", ")} — retire it with \`systemctl --user disable --now ${legacy.join(" ")}\``;
}

/**
 * `up`: start the daemon. With a supervisor installed it starts the service; without
 * one it detaches a serve of its own and waits for the pid lock. Idempotent: an
 * already-running daemon is reported, not raced.
 */
export async function upCommand(config, deps = {}) {
  const spawn = deps.spawn ?? spawnProcess;
  const read = deps.readLock ?? readLock;
  const alive = deps.alive ?? isProcessAlive;
  const waitFor = deps.waitForLock ?? waitForLock;
  const svc = deps.service ?? serviceFor(config);
  const holder = read(config.configDir);
  if (holder && alive(holder)) {
    const status = await svc.status();
    const legacy = Array.isArray(status.legacy) ? status.legacy : [];
    const tail = legacy.length ? `\nlegacy unit still enabled: ${legacy.join(", ")} — the running daemon may not be this package` : "";
    process.stdout.write(`already running (pid ${holder})${tail}\n`);
    process.exitCode = 0;
    return;
  }
  const status = await svc.status();
  if (status.installed) {
    const started = await svc.start();
    if (!started.ok) {
      process.stdout.write(`service start failed: ${started.error}\n`);
      process.exitCode = 1;
      return;
    }
  } else {
    const [exec, script] = selfCommand();
    const child = spawn(exec, [script, "serve"], { detached: true, stdio: "ignore" });
    child?.unref?.();
  }
  const pid = await waitFor(config.configDir, deps.waitMs ?? UP_WAIT_MS, { read, alive, sleep: deps.sleep, pollMs: deps.pollMs });
  if (pid) {
    process.stdout.write(`started (pid ${pid})\n`);
    process.exitCode = 0;
    return;
  }
  process.stdout.write("did not start\n");
  process.exitCode = 1;
}

/**
 * `down`: stop the daemon. With a supervisor it stops the service (systemd's stop is
 * today's Ctrl-C: SIGTERM, and the daemon flushes on the way out). Without one the
 * daemon is asked to flush and exit on its own; SIGTERM only on timeout.
 */
export async function downCommand(config, deps = {}) {
  const dispatch = deps.sendCommand ?? sendCommand;
  const read = deps.readLock ?? readLock;
  const alive = deps.alive ?? isProcessAlive;
  const gone = deps.waitLockGone ?? waitLockGone;
  const kill = deps.kill ?? ((pid) => process.kill(pid, "SIGTERM"));
  const svc = deps.service ?? serviceFor(config);
  const holder = read(config.configDir);
  if (!holder || !alive(holder)) {
    process.stdout.write("not running\n");
    process.exitCode = 0;
    return;
  }
  const status = await svc.status();
  if (status.installed) {
    const stopped = await svc.stop();
    if (!stopped.ok) {
      process.stdout.write(`service stop failed: ${stopped.error}\n`);
      process.exitCode = 1;
      return;
    }
  } else {
    await dispatch(config, { op: "stop" }).catch(() => ({ delivered: false }));
  }
  const waitOpts = { read, alive, sleep: deps.sleep, pollMs: deps.pollMs };
  if (await gone(config.configDir, deps.waitMs ?? DOWN_WAIT_MS, waitOpts)) {
    process.stdout.write(`stopped (pid ${holder})\n`);
    process.exitCode = 0;
    return;
  }
  try {
    kill(holder);
  } catch {}
  if (await gone(config.configDir, deps.killWaitMs ?? KILL_WAIT_MS, waitOpts)) {
    process.stdout.write(`stopped (pid ${holder})\n`);
    process.exitCode = 0;
    return;
  }
  process.stdout.write(`still running (pid ${holder})\n`);
  process.exitCode = 1;
}

/**
 * `status`: is the daemon running, and what keeps it alive. The pid lock is process
 * identity, not state; the restart slot still asks the daemon (`restart status`).
 */
export async function statusCommand(config, deps = {}) {
  const read = deps.readLock ?? readLock;
  const alive = deps.alive ?? isProcessAlive;
  const svc = deps.service ?? serviceFor(config);
  const holder = read(config.configDir);
  const running = Boolean(holder && alive(holder));
  const status = await svc.status();
  process.stdout.write(`${running ? `running (pid ${holder})` : "not running"}\n${serviceLine(status)}\n`);
  process.exitCode = running ? 0 : 1;
}

// ── service: the trigger that keeps the daemon alive, one per platform ──

export async function handleServiceCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("service", rest);
  if (!parsed) return;
  return serviceCommand(parsed, config, log, deps);
}

async function serviceCommand({ verb }, config, log, deps = {}) {
  const svc = deps.service ?? serviceFor(config, deps);
  if (!verb) return refuse("action-required");
  if (verb === "install") {
    const result = await svc.install();
    if (!result.ok) {
      // A drop-in that already owns ExecStart is the user's; install refuses and names it.
      if (result.error === "drop-in") return refuse(`drop-in-overrides-execstart ${result.path}`);
      return refuse(result.error);
    }
    process.stdout.write(`installed (${svc.kind})${result.shell ? ` — through ${result.shell} -lc` : ""}\n`);
    const legacy = Array.isArray(result.legacy) ? result.legacy : [];
    if (legacy.length) {
      process.stdout.write(`legacy unit still enabled: ${legacy.join(", ")} — retire it with \`systemctl --user disable --now ${legacy.join(" ")}\`\n`);
    }
    process.exitCode = 0;
    return;
  }
  if (verb === "uninstall") {
    const result = await svc.uninstall();
    if (!result.ok) return refuse(result.error);
    process.stdout.write(`uninstalled (${svc.kind})\n`);
    process.exitCode = 0;
    return;
  }
  if (verb === "status") {
    const status = await svc.status();
    process.stdout.write(`${serviceLine(status)}\n`);
    process.exitCode = 0;
    return;
  }
  refuse("unknown-verb");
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
    reportRows(sent);
    return;
  }
  if (verb === "redeliver") {
    const target = typeof flags.key === "string" ? flags.key : positional[0] ?? "";
    if (!target) return refuse("target-required");
    // 目标原样交给 daemon：它按 job id 或 key 都能解析，CLI 手里那份快照只会更旧。
    const sent = await dispatch(config, { op: "redeliver", job: target });
    reportSent(sent, (payload) => (payload?.outcome === "done" || payload?.outcome === "delivered" ? "redelivered" : `redelivery ${payload?.outcome ?? "scheduled"}`));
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
    reportRows(sent);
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
  const stdin = deps.stdin ?? process.stdin;
  if (deps.isTTY ?? stdin.isTTY) {
    process.stderr.write("refused: stdin-is-tty\n");
    process.exitCode = 3;
    return;
  }
  const dueAt = dueFrom(flags);
  if ((flags.at !== undefined || flags.in !== undefined) && !dueAt) return refuse("bad-time");
  const graceMs = flags.grace === undefined ? DEFAULT_GRACE_MS : durationMs(flags.grace, null);
  if (graceMs === null) return refuse("bad-grace");
  const read = await readStdinText(PROMPT_MAX_BYTES, stdin);
  const prompt = read.text.trim();
  // 校验全在 daemon（库是真相）；这里只拦「读到的就已经超了」这一件 CLI 自己知道的事。
  if (read.overflow) {
    process.stderr.write("refused: too-long\n");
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
    graceMs,
  });
  reportSent(sent, `scheduled\t${promptPath(config, name)}`);
}

/**
 * The daemon entrypoint. Every collaborator is injectable so the boot order — which is
 * what makes a restart safe — can be asserted without a real platform or a real timer.
 */
export async function serve(config, log, deps = {}) {
  const env = deps.env ?? process.env;
  // The supervisor passes no environment: the daemon spells its platform where a
  // worker reads it, so `agent-relay schedule` inside a worker is a relay round.
  if (!env.AGENT_RELAY_PLATFORM) env.AGENT_RELAY_PLATFORM = PLATFORM;
  const on = deps.on ?? ((event, handler) => process.on(event, handler));
  const exit = deps.exit ?? ((code) => process.exit(code));
  const every = deps.setInterval ?? setInterval;
  const ensureDir = deps.ensurePrivateDir ?? ensurePrivateDir;
  ensureDir(config.configDir);
  ensureDir(config.logDir);
  // 库是真相：第一次启动前必须先把 JSON 导入，否则会从空库重新开始
  if (config.stateDb && !existsSync(config.stateDb())) {
    if (existsSync(config.stateFile())) {
      process.stderr.write(`state database missing: ${config.stateDb()}\nrun: ${MIGRATE_STATE_COMMAND}\n`);
      exit(1);
      return;
    }
  }
  const lock = (deps.acquireLock ?? acquireInstanceLock)({ dir: config.configDir });
  if (!lock) {
    log("error", "serve-lock", `another instance already serves ${PLATFORM} (${config.configDir})`);
    exit(1);
    return;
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
  on("exit", shutdown);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    on(signal, () => {
      shutdown();
      exit(0);
    });
  }
  const adapter = (deps.createPlatform ?? createPlatform)({ config, log });
  core = (deps.createCore ?? createCore)({ adapter, config });
  core.pruneLogs();
  every(() => core.pruneLogs(), 86_400_000).unref();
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
    every(tick, 15_000).unref();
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
  return { core, adapter, shutdown, boot };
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

/**
 * Loops come from the daemon — the only writer. No daemon means no answer, and the
 * answer is said out loud instead of being replaced by a stale snapshot.
 */
async function requireLoops(config, dispatch) {
  let sent = null;
  try {
    sent = await dispatch(config, { op: "loop-list" });
  } catch {
    sent = { delivered: false };
  }
  const payload = payloadOf(sent);
  if (payload?.refused) {
    refuse(payload.refused);
    return null;
  }
  if (!sent?.delivered || !payload?.loops || typeof payload.loops !== "object") {
    process.stdout.write("pending\n");
    process.exitCode = 1;
    return null;
  }
  return payload.loops;
}

export async function loopCommand({ verb, positional, flags }, config, log, deps = {}) {
  const id = positional[0] ?? "";
  if (!verb) return refuse("action-required");
  if (!LOOP_ACTIONS.has(verb)) return refuse("unknown-verb");
  const dispatch = deps.sendCommand ?? sendCommand;
  const send = async (command) => {
    const sent = await dispatch(config, command);
    reportSent(sent, "delivered");
  };
  // Log and show-run read the round ledger, which is a file the CLI owns a reader for;
  // everything about a loop's definition or state asks the daemon.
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
  const loops = await requireLoops(config, dispatch);
  if (!loops) return;
  if (verb === "list") {
    const rows = listLoopRows(config, { all: Boolean(flags.all), loops });
    const lines = formatLoopRows(rows);
    process.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  if (verb === "doctor") {
    const rows = doctorLoopRows(config, { loops });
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
  const target = loops[id];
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

export async function handleNoticeCommand(rest, config, log, deps = {}) {
  const parsed = parseFamily("notice", rest);
  if (!parsed) return;
  return noticeCommand(parsed, config, log, deps);
}

async function noticeCommand({ verb, positional, flags }, config, log, deps = {}) {
  if (verb === "get") {
    const unknown = unknownNoticeFlag(flags, new Set());
    const id = positional[0] ?? "";
    if (unknown) return refuse(`unknown-flag --${unknown}`);
    if (!id) return refuse("notice-id-required");
    const stateDbFile = typeof config.stateDb === "function" ? config.stateDb() : config.stateDb ?? null;
    const { notice, error } = readNotice(stateDbFile, id);
    if (error) return refuse(error);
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
  // 通道的形状是配置里的事实，先在这里拦一次；线程归属只有 daemon 手里的库知道。
  if (channel && !noticeGroups(config)[channel] && !looksLikeChannelId(channel)) return refuse("bad-channel");
  const { text, error } = await readNoticeText(flags.text);
  if (error || !text) return refuse(error ?? "text-required");
  const result = await emitNotice(config, text, {
    title,
    channel: channel || null,
    thread: thread || null,
    log,
    adapter: deps.adapter ?? null,
    dispatch: deps.sendCommand,
  });
  if (result.refused) return refuse(result.refused);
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

/** The command table `main` hands to the parser: one entry per name in the index. */
export function commandTable(config, log, deps = {}) {
  return {
    serve: async () => {
      await serve(config, log, deps.serve);
    },
    up: async () => upCommand(config, deps.up),
    down: async () => downCommand(config, deps.down),
    status: async () => statusCommand(config, deps.status),
    stall: stallCommand,
    job: (parsed) => jobCommand(parsed, config, log),
    schedule: (parsed) => scheduleCommand(parsed, config, log),
    loop: (parsed) => loopCommand(parsed, config, log),
    restart: (parsed) => restartCommand(parsed, config, log),
    service: (parsed) => serviceCommand(parsed, config, log, deps.service),
    thread: (parsed) => threadCommand(parsed, config, log),
    notice: (parsed) => noticeCommand(parsed, config, log),
    soul: (parsed) => soulCommand(parsed, config, log),
    conversation: (parsed) => conversationCommand(parsed, config, log),
  };
}

/** The version the package landed with: package.json sits next to src/, read from disk, never guessed. */
export function readPackageVersion() {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return String(JSON.parse(readFileSync(file, "utf8")).version ?? "");
  } catch {
    return "";
  }
}

export async function main(argv = process.argv.slice(2)) {
  const log = createLog();
  const config = createConfig();
  await runMain(argv, commandTable(config, log), { version: readPackageVersion() });
}

if (import.meta.main) {
  main().catch((error) => {
    createLog()("error", "fatal", String(error?.stack ?? error));
    process.exit(1);
  });
}
