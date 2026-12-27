import { PLATFORM, type Log, type RelayConfig } from "../../../application/contracts/config.ts";
import type { CommandDeps, CommandPayload, ParsedCommand } from "../types.ts";
import { ioOf, refuse } from "../io.ts";
import { CliCommand } from "../engine.ts";
import { renderHelp } from "../help.ts";
import { parseDurationMs } from "../../../domain/shared/duration.ts";
import {
  DEFAULT_GRACE_MS,
  PROMPT_MAX_BYTES,
  dueFrom,
  jobCancelName,
  promptPath,
  readStdinText,
  reportRows,
  reportSent,
  sendCommand,
} from "../plumbing.ts";

export const JOB_ACTIONS = new Set(["cancel", "list", "redeliver", "restart"]);

export const JOB_VERBS = [
  {
    verb: "list",
    usage: "job list [--key <k>]",
    detail: [
      "rounds running now and just finished: status, job id, key, name, deadline, prompt file",
      "a round that has not started yet is `agent-relay schedule list`",
    ],
  },
  {
    verb: "cancel",
    usage: "job cancel <job-id>",
    detail: [
      "stops the running round: SIGTERM to the process group, SIGKILL after 5s",
      "the record is cut at the last progress if a stall notice was sent, at the stop time otherwise",
      "a round that has not started is refused (not-running): drop it with `agent-relay schedule cancel <name>`",
    ],
  },
  {
    verb: "restart",
    usage: "job restart <job-id> [what to change]",
    detail: [
      "stops the round, then starts a new one in the same agent session",
      "default prompt: the built-in restart note (continue where it stopped, don't redo finished work, don't retry what failed), your words ahead of it when given",
      "only a running round; a finished one is refused (not-running). The reply lands in the original thread",
    ],
  },
  {
    verb: "redeliver",
    usage: "job redeliver <job-id|key>",
    detail: [
      "re-sends a reply whose delivery failed while its body is still in state",
      "a body already reclaimed is refused: nothing-to-redeliver",
    ],
  },
];

const JOB_SECTIONS = [
  {
    heading: "stall notices",
    lines: [
      'handle the notice, don\'t carry on with the task: "kill" → job cancel, "continue <what to change>" → job restart',
      "the job id is in the notice body; copy it, don't guess",
      "never kill the process yourself and never edit the ledger: relay then loses the stop time and the record",
    ],
  },
  {
    heading: "limits",
    lines: [
      "12 self-started rounds per key per hour (RUNAWAY_PER_HOUR); over that, rejected:runaway",
      "one job per conversation at a time; a due job queues behind the thread",
      "a command envelope is valid for 10 minutes; stale command files are dropped",
    ],
  },
  { heading: "exit", lines: ["0 accepted | 1 daemon not running | 3 refused:<reason>"] },
];

const JOB_SUMMARY = [
  "`schedule` queues a round, `job` manages the running and the just-finished one",
  "a job is addressed by id; the name is an alias",
  "flags, gates and exit codes below",
];

const SCHEDULE_VERBS = [
  {
    verb: "create",
    usage: "schedule --name <n> [--in <dur> | --at <iso>]\n[--grace <dur>] [--join]",
    detail: [
      "the body comes from stdin to EOF, at least 1 byte and at most 8 KiB",
      "the target is this turn's conversation or loop round (AGENT_RELAY_CONVERSATION_ID or AGENT_RELAY_LOOP_ROUND_ID); there is no flag for another target",
      "outside a relay turn (neither id in the environment) the create is refused",
      "<dur> is a number and a unit: 90s, 30m, 1.5h, 1d. 0m means now",
      "<at> is an ISO timestamp with an offset",
      "name: [a-z0-9][a-z0-9._-]{0,63}, unique for good",
      "neither --in nor --at: the round runs as soon as this conversation goes idle",
      "--grace <dur>   how long a due round may wait for the thread, default 6h",
      "--join          steer this body into a round already running at that moment",
      "                instead of waiting behind it",
    ],
    example: `agent-relay schedule --name vps-renew-20261201 \\
    --at 2026-11-29T10:00:00+08:00 <<'EOF'
why this round exists, what to check, what done looks like, where the evidence goes
EOF`,
  },
  {
    verb: "list",
    usage: "schedule list",
    detail: ["the rounds that have not started yet"],
    example: "schedule list",
  },
  {
    verb: "cancel",
    usage: "schedule cancel <name>",
    detail: [
      "drops a round that has not started; one already running is a job, so job cancel <id>",
    ],
    example: "schedule cancel vps-renew-20261201",
  },
];

const SCHEDULE_SECTIONS = [
  {
    heading: "limits",
    lines: [
      "12 self-started rounds per key per hour",
      "one job per conversation at a time; a due round waits for the thread to go idle",
    ],
  },
  {
    heading: "exit",
    lines: ["0 accepted (scheduled / cancelled) | 1 daemon not running | 3 refused:<reason>"],
  },
];

const SCHEDULE_SUMMARY = [
  "queue one round back into this turn's conversation or loop round",
  "the body is stdin, the name is unique and never reused, one task of a kind at a time",
];

export function jobHelp() {
  return renderHelp({
    title: "agent-relay job — running and just-finished rounds",
    summary: JOB_SUMMARY,
    verbs: JOB_VERBS,
    sections: JOB_SECTIONS,
  });
}

export function scheduleHelp() {
  return renderHelp({
    title: "agent-relay schedule — one round, queued for a later moment",
    summary: SCHEDULE_SUMMARY,
    verbs: SCHEDULE_VERBS,
    sections: SCHEDULE_SECTIONS,
  });
}

const STALL_PAGE = [
  "agent-relay stall — gone",
  "",
  "usage:",
  "  agent-relay stall …    refused: unknown-command",
  "",
  "  handle a stall notice with `job cancel <id>` or `job restart <id>`",
  "",
].join("\n");

async function jobCommand(
  { verb, positional, flags }: ParsedCommand,
  config: RelayConfig,
  _log: Log,
  deps: CommandDeps = {},
) {
  const io = ioOf(deps);
  const dispatch = deps.sendCommand ?? sendCommand;
  if (!verb) return refuse("action-required", { io });
  if (!JOB_ACTIONS.has(verb)) return refuse("unknown-verb", { io });
  if (verb === "list") {
    const sent = await dispatch(config, {
      op: "list-jobs",
      key: typeof flags.key === "string" ? flags.key : null,
    });
    reportRows(sent, io);
    return;
  }
  if (verb === "redeliver") {
    const target = typeof flags.key === "string" ? flags.key : (positional[0] ?? "");
    if (!target) return refuse("target-required", { io });
    // hand the target to the daemon as-is: it can resolve by job id or key, and the snapshot in the CLI's hand is only staler.
    const sent = await dispatch(config, { op: "redeliver", job: target });
    reportSent(
      sent,
      (payload: CommandPayload | null) =>
        payload?.outcome === "done" || payload?.outcome === "delivered"
          ? "redelivered"
          : `redelivery ${String(payload?.outcome ?? "scheduled")}`,
      io,
    );
    return;
  }
  const id = positional[0] ?? (typeof flags.job === "string" ? flags.job : "");
  if (!id) return refuse("missing-id", { io });
  if (verb === "cancel") {
    const sent = await dispatch(config, { op: "cancel-job", job: id });
    reportSent(sent, "cancelled", io);
    return;
  }
  const text = positional.slice(1).join(" ").trim();
  const sent = await dispatch(config, { op: "restart-job", job: id, text });
  reportSent(sent, "restarted", io);
}

async function scheduleCommand(
  { verb, positional, flags }: ParsedCommand,
  config: RelayConfig,
  _log: Log,
  deps: CommandDeps = {},
) {
  const io = ioOf(deps);
  const dispatch = deps.sendCommand ?? sendCommand;
  const env = deps.env ?? process.env;
  const action = verb || "create";
  const active = env.AGENT_RELAY_PLATFORM === PLATFORM;
  if (action === "list") {
    if (!active) return refuse("bad-platform", { io });
    const sent = await dispatch(config, { op: "list-jobs", scheduledOnly: true });
    reportRows(sent, io);
    return;
  }
  if (action === "cancel") {
    const name = jobCancelName(flags, positional);
    if (!active) return refuse("bad-platform", { io });
    if (!name) return refuse("name-required", { io });
    const sent = await dispatch(config, { op: "cancel-schedule", name });
    reportSent(sent, "cancelled", io);
    return;
  }
  if (action !== "create") return refuse("unknown-verb", { io });
  // the target comes only from the env this round's spawn injected: schedule only schedules for the current session/round, it does not accept another id from the CLI
  const conversationId = Number.isFinite(Number(env.AGENT_RELAY_CONVERSATION_ID))
    ? Number(env.AGENT_RELAY_CONVERSATION_ID)
    : null;
  const targetRoundId = Number.isFinite(Number(env.AGENT_RELAY_LOOP_ROUND_ID))
    ? Number(env.AGENT_RELAY_LOOP_ROUND_ID)
    : null;
  const name = jobCancelName(flags, []);
  if (!active) return refuse("bad-platform", { io });
  if (!conversationId && !targetRoundId) return refuse("missing-target", { io });
  if (conversationId && targetRoundId) return refuse("two-targets", { io });
  if (!name) return refuse("name-required", { io });
  const stdin = deps.stdin ?? process.stdin;
  if (deps.isTTY ?? stdin.isTTY) {
    io.stderr.write("refused: stdin-is-tty\n");
    io.setExitCode(3);
    return;
  }
  const dueAt = dueFrom(flags);
  if ((flags.at !== undefined || flags.in !== undefined) && !dueAt)
    return refuse("bad-time", { io });
  const graceMs = flags.grace === undefined ? DEFAULT_GRACE_MS : parseDurationMs(flags.grace);
  if (graceMs === null) return refuse("bad-grace", { io });
  const read = await readStdinText(PROMPT_MAX_BYTES, stdin);
  const prompt = read.text.trim();
  // all validation is on the daemon (the db is truth); here we only stop the one thing the CLI itself knows: "what was read is already over".
  if (read.overflow) {
    io.stderr.write("refused: too-long\n");
    io.setExitCode(3);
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
  reportSent(sent, `scheduled\t${promptPath(config, name)}`, io);
}

// The tombstone stays: an older prompt told agents to run `agent-relay stall`, and a
// wrong command should point at the right one.
function stallCommand(
  _parsed: ParsedCommand,
  _config: RelayConfig,
  _log: Log,
  deps: CommandDeps = {},
) {
  const io = ioOf(deps);
  io.stderr.write("refused: unknown-command\n");
  io.stderr.write(
    "use `agent-relay job cancel <id>` to stop, `agent-relay job restart <id>` to restart\n",
  );
  io.setExitCode(3);
}

export class JobCommand extends CliCommand {
  constructor() {
    super({
      name: "job",
      usage: "job <action> …",
      summary: "cancel, list, redeliver or restart a running round",
      page: jobHelp,
      actions: ["cancel", "list", "redeliver", "restart"],
      options: [
        ["--key <k>", "the conversation key"],
        ["--job <id>", "the job id"],
      ],
    });
  }
  run(parsed: ParsedCommand, config: RelayConfig, log: Log, deps: CommandDeps) {
    return jobCommand(parsed, config, log, deps);
  }
}

export class ScheduleCommand extends CliCommand {
  constructor() {
    super({
      name: "schedule",
      usage: "schedule [create|list|cancel] …",
      summary: "queue one round for a later moment",
      page: scheduleHelp,
      actions: ["create", "list", "cancel"],
      defaultAction: true,
      options: [
        ["--name <n>", "the schedule's name, unique for good"],
        ["--in <dur>", "when it is due, counted from now"],
        ["--at <iso>", "when it is due, as a timestamp"],
        ["--grace <dur>", "how long a due round may wait for the thread"],
        ["--join", "steer into a round already running at that moment"],
      ],
    });
  }
  run(parsed: ParsedCommand, config: RelayConfig, log: Log, deps: CommandDeps) {
    return scheduleCommand(parsed, config, log, deps);
  }
}

export class StallCommand extends CliCommand {
  constructor() {
    super({
      name: "stall",
      usage: "stall …",
      summary: "gone; use `job cancel` / `job restart`",
      page: STALL_PAGE,
    });
  }
  run(parsed: ParsedCommand, config: RelayConfig, log: Log, deps: CommandDeps) {
    return stallCommand(parsed, config, log, deps);
  }
}

export const job = new JobCommand();
export const schedule = new ScheduleCommand();
export const stall = new StallCommand();
