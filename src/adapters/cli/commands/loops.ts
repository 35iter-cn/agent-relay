import { localStamp } from "../../../domain/shared/time.ts";
import {
  MAX_LOOPS,
  isLoopId,
  loopBotId,
  loopIdForSlug,
  validateBotId,
  validateLoopTitle,
  validateSchedule,
  validateSlug,
} from "../../../domain/loops/model.ts";
import { loopDueAt } from "../../../domain/loops/schedule.ts";
import {
  canonicalPromptPath,
  validateLoopPrompt,
  validatePromptFile,
} from "../../persistence/prompt-files.ts";
import { findRound, listRounds } from "../../persistence/loop-history.ts";
import { ioOf, refuse } from "../io.ts";
import { CliCommand } from "../engine.ts";
import { payloadOf, reportSent, sendCommand } from "../plumbing.ts";
import type { RelayConfig } from "../../../application/contracts/config.ts";
import type { Loop } from "../../../domain/loops/types.ts";
import type { CliIo } from "../io.ts";
import type { CommandFile } from "../../../application/contracts/types.ts";
import type { CommandDeps, DispatchResult, ParsedCommand, SendCommandFn } from "../types.ts";

export const LOOP_ACTIONS = new Set([
  "create",
  "list",
  "show",
  "update",
  "pause",
  "resume",
  "delete",
  "run",
  "log",
  "show-run",
  "doctor",
]);

import { loopHelp } from "./loops-help.ts";
export { LOOP_VERBS, loopHelp } from "./loops-help.ts";

interface LoopRow {
  id: string;
  state: string;
  schedule: string;
  due: number;
  overMs: number;
  lastOutcome: string;
  prompt: string;
}

interface DoctorRow {
  id: string;
  level: string;
  problems: string[];
}

function unknownBotProblem(
  config: Pick<RelayConfig, "bots"> | null | undefined,
  botId: unknown,
): string | null {
  const table = config?.bots;
  if (!table || typeof table !== "object") return null;
  const ids = Object.keys(table);
  if (!ids.length) return null;
  return ids.includes(String(botId ?? "").trim()) ? null : "unknown-bot";
}

const TRANSCRIPT_HINTS: Record<string, string> = {
  omp: "jsonl under ~/.omp/agent/sessions/<project>/ named <start>_<sessionId>.jsonl; parse the lines yourself",
  pi: "jsonl under ~/.pi/agent/sessions/<project>/ named <start>_<sessionId>.jsonl; parse the lines yourself",
  claude: "jsonl at ~/.claude/projects/<project>/<sessionId>.jsonl; parse the lines yourself",
  opencode:
    "sqlite at ~/.local/share/opencode/opencode.db; session_v2 and session_message tables keyed by sessionId",
};

const LOG_HEADER = "runId\ttime\ttrigger\toutcome\tsession\terror";

export function listLoopRows(
  config: RelayConfig,
  { nowMs = Date.now(), loops = {} }: { nowMs?: number; loops?: Record<string, Loop> } = {},
): LoopRow[] {
  const rows: LoopRow[] = [];
  for (const loop of Object.values(loops ?? {})) {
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
  return rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function formatLoopRows(rows: LoopRow[]): string[] {
  return rows.map((row) => {
    const due = Number.isFinite(row.due) ? localStamp(row.due) : "-";
    const late = row.overMs > 60_000 ? ` overdue ${Math.round(row.overMs / 60_000)}m` : "";
    return `${row.id}\t${row.state}\t${row.schedule}\t${due}${late}\t${row.lastOutcome}\t${row.prompt}`;
  });
}

export function doctorLoopRows(
  config: RelayConfig,
  { loops = {} }: { loops?: Record<string, Loop> } = {},
): DoctorRow[] {
  const allowedWarnings = new Set(["legacy-id", "skip-recent"]);
  const rows: DoctorRow[] = [];
  for (const loop of Object.values(loops ?? {})) {
    if (loop.state === "deleted") continue;
    const id = String(loop.id ?? "");
    const problems: string[] = [];
    if (!isLoopId(id)) problems.push("bad-loop-id");
    else if (/^loop-[a-z]+-\d+$/.test(id)) problems.push("legacy-id");
    const refused = validatePromptFile(canonicalPromptPath(config.configDir, id));
    if (refused) problems.push(refused);
    if (refused === "prompt-file-missing" && String(loop.prompt ?? "").trim())
      problems.push("inline-prompt");
    if (validateSchedule({ cron: loop.cron, nowMs: Date.now() })) problems.push("bad-schedule");
    const botRefused = unknownBotProblem(config, loopBotId(loop));
    if (botRefused) problems.push(botRefused);
    const skippedAt = Date.parse(loop.lastSkipAt ?? "");
    if (Number.isFinite(skippedAt) && Date.now() - skippedAt < 7 * 86_400_000)
      problems.push("skip-recent");
    const level = !problems.length
      ? "ok"
      : problems.every((item) => allowedWarnings.has(item))
        ? "warn"
        : "fail";
    rows.push({ id, level, problems });
  }
  return rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/**
 * Loops come from the daemon — the only writer. No daemon means no answer, and the
 * answer is said out loud instead of being replaced by a stale snapshot.
 */
async function requireLoops(
  config: RelayConfig,
  dispatch: SendCommandFn,
  io: CliIo = ioOf(),
): Promise<Record<string, Loop> | null> {
  const reject = (reason: string) => refuse(reason, { io });
  let sent: DispatchResult | null = null;
  try {
    sent = await dispatch(config, { op: "loop-list" });
  } catch {
    sent = { delivered: false, result: null, file: "" };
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
  return payload.loops as Record<string, Loop>;
}

async function loopCommand(
  { verb, positional, flags }: ParsedCommand,
  config: RelayConfig,
  deps: CommandDeps = {},
) {
  const io = ioOf(deps);
  const reject = (reason: string) => refuse(reason, { io });
  const id = positional[0] ?? "";
  if (!verb) return reject("action-required");
  if (!LOOP_ACTIONS.has(verb)) return reject("unknown-verb");
  const dispatch = deps.sendCommand ?? sendCommand;
  const send = async (command: CommandFile) => {
    const sent = await dispatch(config, command);
    reportSent(sent, "delivered", io);
  };
  // Log and show-run read the round ledger, which is a file the CLI owns a reader for;
  // everything about a loop's definition or state asks the daemon.
  if (verb === "log") {
    const limit = Number(flags.limit ?? 20);
    const rounds = listRounds(config.loopHistoryDir, id, {
      limit: Number.isFinite(limit) ? limit : 20,
    });
    const lines = rounds.map((round) =>
      `${round.runId}\t${localStamp(Date.parse(round.at ?? ""))}\t${round.trigger}\t${round.outcome}\t${round.agentSessionId ?? "-"}\t${round.error ?? ""}`.trimEnd(),
    );
    io.stdout.write(`${[LOG_HEADER, ...lines].join("\n")}\n`);
    return;
  }
  if (verb === "show-run") {
    const round = findRound(config.loopHistoryDir, id);
    if (!round) {
      reject("not-found");
      return;
    }
    io.stdout.write(
      `${round.runId}\t${round.trigger}\t${round.outcome}\t${round.messageId ?? "-"}\t${round.bot ?? "-"}\t${round.roundId ?? "-"}\t${round.agentSessionId ?? "-"}\t${round.sessionFile ?? "-"}\n${round.output ?? ""}\n`,
    );
    const agent = round.bot ? String(config.bots?.[String(round.bot)]?.agent ?? "") : "";
    const hint = round.sessionFile ? undefined : TRANSCRIPT_HINTS[agent.split("/").pop() ?? ""];
    if (hint) io.stdout.write(`read:\t${hint}\n`);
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
    const lines = rows.map((row) => `${row.id}\t${row.level}\t${row.problems.join(",") || "-"}`);
    io.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    io.setExitCode(rows.some((row) => row.level === "fail") ? 3 : 0);
    return;
  }
  if (verb === "create" || verb === "update") {
    if (flags.thread !== undefined || flags["no-thread"] !== undefined) {
      reject("thread-flag-removed");
      return;
    }
    if (
      flags["prompt-file"] !== undefined ||
      flags.prompt !== undefined ||
      flags["allow-inline"] !== undefined
    ) {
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
      validateSchedule({ cron, nowMs: Date.now() }) ??
      (slug ? validateSlug(slug) : "slug-required") ??
      validateBotId(botId) ??
      unknownBotProblem(config, botId) ??
      validateLoopTitle(title) ??
      validateLoopPrompt({ id, configDir: config.configDir });
    if (refused) {
      reject(refused);
      return;
    }
    const active = Object.values(loops).filter((loop) => loop.state !== "deleted").length;
    if (active >= MAX_LOOPS) {
      reject("too-many-loops");
      return;
    }
    await send({
      op: "loop-create",
      id,
      cron,
      title,
      botId,
      createdBy:
        process.env.AGENT_RELAY_CONVERSATION_ID || process.env.AGENT_RELAY_LOOP_ROUND_ID || null,
    });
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
        ...(Number.isFinite(Date.parse(target.lastSkipAt ?? ""))
          ? [`skipped: ${localStamp(Date.parse(String(target.lastSkipAt ?? "")))}`]
          : []),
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
    const command: CommandFile = { op: "loop-update", id };
    if (flags.every !== undefined || flags.at !== undefined) {
      reject("cron-required");
      return;
    }
    if (flags.cron !== undefined) {
      const cron = typeof flags.cron === "string" ? flags.cron : null;
      const refused = validateSchedule({ cron, nowMs: Date.now() });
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

export class LoopCommand extends CliCommand {
  constructor() {
    super({
      name: "loop",
      usage: "loop <action> …",
      summary: "a prompt on a clock, a fresh session every round",
      page: loopHelp,
      actions: [
        "create",
        "list",
        "show",
        "update",
        "pause",
        "resume",
        "delete",
        "run",
        "log",
        "show-run",
        "doctor",
      ],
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
    });
  }
  run(parsed: ParsedCommand, config: RelayConfig, deps: CommandDeps) {
    return loopCommand(parsed, config, deps);
  }
}

export const loop = new LoopCommand();
