import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { localStamp } from "../../../domain/shared/time.ts";
import { MAX_LOOPS, isLoopId, loopBotId, loopIdForSlug, validateBotId, validateLoopTitle, validateSchedule, validateSlug } from "../../../domain/loops/model.ts";
import { loopDueAt } from "../../../domain/loops/schedule.ts";
import { canonicalPromptPath, validateLoopPrompt, validatePromptFile } from "../../../adapters/persistence/prompt-files.ts";
import { findRound, listRounds } from "../../../adapters/persistence/loop-history.ts";
import { ioOf, refuse } from "../io.ts";
import { parseCommand } from "../engine.ts";
import { renderHelp } from "../help.ts";
import { payloadOf, reportSent, sendCommand } from "../plumbing.ts";

export const LOOP_ACTIONS = new Set(["create", "list", "show", "update", "pause", "resume", "delete", "run", "log", "show-run", "doctor"]);

import { LOOP_VERBS, loopHelp } from "./loops-help.ts";
export { LOOP_VERBS, loopHelp } from "./loops-help.ts";

function unknownBotProblem(config: any, botId: any) {
  const table = config?.bots;
  if (!table || typeof table !== "object") return null;
  const ids = Object.keys(table);
  if (!ids.length) return null;
  return ids.includes(String(botId ?? "").trim()) ? null : "unknown-bot";
}

export function listLoopRows(config: any, { nowMs = Date.now(), loops = {} }: any = {}) {
  const rows = [];
  for (const loop of Object.values(loops ?? {}) as any[]) {
    if (loop.state === "deleted") continue;
    const due = loopDueAt(loop);
    rows.push({
      id: loop.id,
      state: loop.state,
      schedule: `cron ${loop.cron ?? "-"}`,
      due,
      overMs: loop.state === "armed" && Number.isFinite(due) ? Math.max(0, nowMs - due) : 0,
      lastOutcome: loop.lastOutcome ?? "-",
      prompt: canonicalPromptPath(config.configDir, loop.id),
    });
  }
  return rows.sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));
}

export function formatLoopRows(rows: any) {
  return rows.map((row: any) => {
    const due = Number.isFinite(row.due) ? localStamp(row.due) : "-";
    const late = row.overMs > 60_000 ? ` overdue ${Math.round(row.overMs / 60_000)}m` : "";
    return `${row.id}\t${row.state}\t${row.schedule}\t${due}${late}\t${row.lastOutcome}\t${row.prompt}`;
  });
}

export function doctorLoopRows(config: any, { loops = {} }: any = {}) {
  const allowedWarnings = new Set(["legacy-id", "skip-recent"]);
  const rows = [];
  for (const loop of Object.values(loops ?? {}) as any[]) {
    if (loop.state === "deleted") continue;
    const id = String(loop.id ?? "");
    const problems = [];
    if (!isLoopId(id)) problems.push("bad-loop-id");
    else if (/^loop-[a-z]+-\d+$/.test(id)) problems.push("legacy-id");
    const refused = validatePromptFile(canonicalPromptPath(config.configDir, id));
    if (refused) problems.push(refused);
    if (refused === "prompt-file-missing" && String(loop.prompt ?? "").trim()) problems.push("inline-prompt");
    if (validateSchedule({ cron: loop.cron })) problems.push("bad-schedule");
    const botRefused = unknownBotProblem(config, loopBotId(loop));
    if (botRefused) problems.push(botRefused);
    const skippedAt = Date.parse(loop.lastSkipAt ?? "");
    if (Number.isFinite(skippedAt) && Date.now() - skippedAt < 7 * 86_400_000) problems.push("skip-recent");
    const level = !problems.length ? "ok" : problems.every((item: any) => allowedWarnings.has(item)) ? "warn" : "fail";
    rows.push({ id, level, problems });
  }
  return rows.sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));
}

/**
 * Loops come from the daemon — the only writer. No daemon means no answer, and the
 * answer is said out loud instead of being replaced by a stale snapshot.
 */
async function requireLoops(config: any, dispatch: any, io = ioOf()) {
  const reject = (reason: any) => refuse(reason, { io });
  let sent = null;
  try {
    sent = await dispatch(config, { op: "loop-list" });
  } catch {
    sent = { delivered: false };
  }
  const payload = payloadOf(sent);
  if (payload?.refused) {
    reject(payload.refused);
    return null;
  }
  if (!sent?.delivered || !payload?.loops || typeof payload.loops !== "object") {
    io.stdout.write("pending\n");
    io.setExitCode(1);
    return null;
  }
  return payload.loops;
}

export async function handleLoopCommand(rest: any, config: any, log: any, deps: any = {}) {
  const parsed = parseCommand(loopDescriptor, rest, deps);
  if (!parsed) return;
  return loopCommand(parsed, config, log, deps);
}

export async function loopCommand({ verb, positional, flags }: any, config: any, log: any, deps: any = {}) {
  const io = ioOf(deps);
  const reject = (reason: any) => refuse(reason, { io });
  const id = positional[0] ?? "";
  if (!verb) return reject("action-required");
  if (!LOOP_ACTIONS.has(verb)) return reject("unknown-verb");
  const dispatch = deps.sendCommand ?? sendCommand;
  const send = async (command: any) => {
    const sent = await dispatch(config, command);
    reportSent(sent, "delivered", io);
  };
  // Log and show-run read the round ledger, which is a file the CLI owns a reader for;
  // everything about a loop's definition or state asks the daemon.
  if (verb === "log") {
    const limit = Number(flags.limit ?? 20);
    const rounds = listRounds(config.loopHistoryDir, id, { limit: Number.isFinite(limit) ? limit : 20 });
    const lines = rounds.map(
      (round) => `${round.runId}\t${localStamp(Date.parse(round.at ?? ""))}\t${round.trigger}\t${round.outcome}\t${round.error ?? ""}`.trimEnd(),
    );
    io.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  if (verb === "show-run") {
    const round = findRound(config.loopHistoryDir, id);
    if (!round) {
      reject("not-found");
      return;
    }
    io.stdout.write(`${round.runId}\t${round.trigger}\t${round.outcome}\t${round.messageId ?? "-"}\t${round.bot ?? "-"}\n${round.output ?? ""}\n`);
    return;
  }
  const loops = await requireLoops(config, dispatch, io);
  if (!loops) return;
  if (verb === "list") {
    if (flags.all !== undefined) {
      reject("all-flag-removed");
      return;
    }
    const rows = listLoopRows(config, { loops });
    const lines = formatLoopRows(rows);
    io.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  if (verb === "doctor") {
    const rows = doctorLoopRows(config, { loops });
    const lines = rows.map((row: any) => `${row.id}\t${row.level}\t${row.problems.join(",") || "-"}`);
    io.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    io.setExitCode(rows.some((row: any) => row.level === "fail") ? 3 : 0);
    return;
  }
  if (verb === "create" || verb === "update") {
    if (flags.thread !== undefined || flags["no-thread"] !== undefined) {
      reject("thread-flag-removed");
      return;
    }
    if (flags["prompt-file"] !== undefined || flags.prompt !== undefined || flags["allow-inline"] !== undefined) {
      reject("prompt-flag-removed");
      return;
    }
  }
  if (verb === "create") {
    const slug = typeof flags.slug === "string" ? flags.slug.trim() : "";
    if (flags.every !== undefined || flags.at !== undefined) {
      reject("cron-required");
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
      validateLoopPrompt({ id, configDir: config.configDir });
    if (refused) {
      reject(refused);
      return;
    }
    const active = Object.values(loops).filter((loop: any) => loop.state !== "deleted").length;
    if (active >= MAX_LOOPS) {
      reject("too-many-loops");
      return;
    }
    await send(
      {
        op: "loop-create",
        id,
        cron,
        title,
        botId,
        createdBy: process.env.AGENT_RELAY_CONVERSATION_ID || process.env.AGENT_RELAY_LOOP_ROUND_ID || null,
      },
    );
    return;
  }
  if (!id) {
    reject("missing-id");
    return;
  }
  if (!isLoopId(id)) {
    reject("bad-loop-id");
    return;
  }
  const target = loops[id];
  if (!target || target.state === "deleted") {
    reject("not-found");
    return;
  }
  if (verb === "show") {
    io.stdout.write(
      [
        `id: ${target.id}`,
        `state: ${target.state}`,
        `bot: ${target.botId ?? "pi"}`,
        `schedule: cron ${target.cron ?? "-"}`,
        `due: ${Number.isFinite(loopDueAt(target)) ? localStamp(loopDueAt(target)) : "-"}`,
        `rounds: ${target.lastRound ?? 0}  last: ${target.lastOutcome ?? "-"}  streak: ${target.failStreak ?? 0}`,
        ...(Number.isFinite(Date.parse(target.lastSkipAt ?? "")) ? [`skipped: ${localStamp(Date.parse(target.lastSkipAt))}`] : []),
        `prompt-file: ${canonicalPromptPath(config.configDir, target.id)}`,
        "",
      ].join("\n"),
    );
    return;
  }
  if (verb === "run") {
    await send({ op: "loop-run", id });
    return;
  }
  if (verb === "delete") {
    await send({ op: "loop-delete", id });
    return;
  }
  if (verb === "pause" || verb === "resume") {
    await send({ op: "loop-state", id, state: verb === "pause" ? "paused" : "armed" });
    return;
  }
  if (verb === "update") {
    const command: any = { op: "loop-update", id };
    if (flags.every !== undefined || flags.at !== undefined) {
      reject("cron-required");
      return;
    }
    if (flags.cron !== undefined) {
      const cron = typeof flags.cron === "string" ? flags.cron : null;
      const refused = validateSchedule({ cron });
      if (refused) {
        reject(refused);
        return;
      }
      command.cron = cron;
    }
    if (flags.bot !== undefined) {
      const botId = String(flags.bot ?? "").trim();
      const refused = validateBotId(botId) ?? unknownBotProblem(config, botId);
      if (refused) {
        reject(refused);
        return;
      }
      command.botId = botId;
    }
    if (flags.title !== undefined) {
      const title = String(flags.title).trim();
      const refused = validateLoopTitle(title);
      if (refused) {
        reject(refused);
        return;
      }
      command.title = title;
    }
    await send(command);
    return;
  }
  reject("unknown-verb");
}

export const loopDescriptor = {
  name: "loop",
  usage: "loop <action> …",
  summary: "a prompt on a clock, a fresh session every round",
  page: loopHelp,
  actions: ["create", "list", "show", "update", "pause", "resume", "delete", "run", "log", "show-run", "doctor"],
  options: [
    ["--slug <name>", "the id becomes <name>-slack"],
    ["--bot <id>", "the bot that runs and posts this loop"],
    ["--cron <expr>", "five fields: min hour dom mon dow"],
    ["--title <text>", "the name in each message header"],
    ["--limit <n>", "how many rounds to print"],
    ["--every <dur>", "removed: a loop needs a cron expression"],
    ["--at <iso>", "removed: a loop needs a cron expression"],
    ["--thread <ts>", "removed: a loop posts into its own thread"],
    ["--no-thread", "removed: a loop posts into its own thread"],
    ["--prompt-file <path>", "removed: the prompt is <configDir>/prompts/loops/<id>/prompt.md"],
    ["--prompt <text>", "removed: the prompt is <configDir>/prompts/loops/<id>/prompt.md"],
    ["--allow-inline", "removed: the prompt is <configDir>/prompts/loops/<id>/prompt.md"],
    ["--all", "removed: list already shows every loop; a deleted loop is gone"],
  ],
  run: loopCommand,
};