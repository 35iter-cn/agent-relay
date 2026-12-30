import { PLATFORM } from "../../../application/contracts/config.ts";
import { RESTART_WAIT_MS } from "../../../application/shared/limits.ts";
import { localStamp } from "../../../domain/shared/time.ts";
import { parseDurationMs } from "../../../domain/shared/duration.ts";
import { serviceFor } from "../../service/index.ts";
import { ioOf, refuse } from "../io.ts";
import { CliCommand } from "../engine.ts";
import { renderHelp } from "../help.ts";
import { sendCommand } from "../plumbing.ts";
import type { RelayConfig } from "../../../application/contracts/config.ts";
import type { RestartRecord } from "../../../application/contracts/runtime.ts";
import type { CliFlags, CommandDeps, DispatchResult, ParsedCommand } from "../types.ts";
import { resolveTurnIdentity } from "../identity.ts";

/**
 * One restart slot, rendered for `restart status`. The slot comes from the daemon;
 * a CLI that reads the state document sees a snapshot that stopped moving.
 */
function formatRestartSlot(
  slot: RestartRecord | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!slot) return `${PLATFORM}: nothing pending`;
  const seq = slot.seq;
  if (slot.status === "pending") {
    const waited = slot.requestedAt
      ? Math.max(0, Math.round((nowMs - Date.parse(slot.requestedAt)) / 60_000))
      : 0;
    const deadline = slot.deadlineAt
      ? `deadline ${localStamp(Date.parse(slot.deadlineAt))}`
      : "no deadline";
    return `${PLATFORM}: request ${seq} pending, ${waited} min waited, ${deadline}`;
  }
  if (slot.status === "stopping")
    return `${PLATFORM}: request ${seq} stopping, ${Math.round((Number(slot.waitedMs) || 0) / 60_000)} min waited`;
  if (slot.status === "done") {
    return `${PLATFORM}: request ${seq} done, ${Math.round((Number(slot.waitedMs) || 0) / 60_000)} min waited, ${Number(slot.finishedJobs) || 0} round(s) finished`;
  }
  return `${PLATFORM}: request ${seq} ${slot.status}`;
}

// One request to the one daemon. A daemon that cannot take one is reported, not
// hidden: the restart path has no rollback.
async function requestRestartAll(config: RelayConfig, flags: CliFlags, deps: CommandDeps = {}) {
  const io = ioOf(deps);
  const dispatch = deps.sendCommand ?? sendCommand;
  const fallbackWait = deps.waitMs ?? RESTART_WAIT_MS;
  let ask = fallbackWait;
  if (flags.wait === "0") ask = 0;
  else if (flags.wait !== undefined) {
    const parsedWait = parseDurationMs(flags.wait);
    if (parsedWait === null || !Number.isFinite(parsedWait)) {
      io.stderr.write("refused: wait-invalid\n");
      io.setExitCode(3);
      return { refused: "wait-invalid" };
    }
    ask = parsedWait;
  }
  const identity = resolveTurnIdentity(deps);
  const by =
    identity.conversationId != null
      ? String(identity.conversationId)
      : identity.loopRoundId != null
        ? String(identity.loopRoundId)
        : "";
  const lines: string[] = [];
  let code = 0;
  if (!flags["no-trigger"]) {
    const svc = deps.service ?? serviceFor(config, deps);
    const status = await svc.status();
    if (!status.installed) {
      const line = "refused: no-supervisor — nothing would pull the daemon back after it exits 75";
      lines.push(`${PLATFORM}: ${line}`);
      io.stdout.write(`${lines.join("\n")}\n`);
      io.stderr.write(
        "run: agent-relay service install, or `agent-relay up` to start one without a trigger; --no-trigger when something else supervises this process\n",
      );
      io.setExitCode(3);
      return { lines, refused: "no-supervisor" };
    }
  }
  let sent: DispatchResult | null = null;
  try {
    sent = await dispatch(config, {
      op: "restart",
      waitMs: ask,
      reason: String(flags.reason ?? ""),
      by,
    });
  } catch {
    sent = { delivered: false, result: null, file: "" };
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
    const result = sent.result ?? {};
    const request = result.request;
    const superseded = result.superseded;
    lines.push(
      superseded
        ? `${PLATFORM}: superseded (request ${String(request)} replaced ${String(superseded)})`
        : `${PLATFORM}: queued (request ${String(request)})`,
    );
  }
  io.stdout.write(`${lines.join("\n")}\n`);
  io.setExitCode(code);
  return { lines };
}

// No daemon answered: nothing is running that we could wait for. Start the
// supervisor's service when there is one; without one there is nothing to start,
// and `up` is the command that detaches a serve of its own.
async function startServiceOrSay(
  config: RelayConfig,
  deps: CommandDeps = {},
  reason: string = "daemon not running",
): Promise<string> {
  const svc = deps.service ?? serviceFor(config);
  const status = await svc.status();
  if (!status.installed) return `${reason}; no service installed — run \`agent-relay up\``;
  const started = await svc.start();
  return started.ok
    ? `${reason}; service started`
    : `${reason}; service start failed: ${started.error}`;
}

// A daemon that answers but predates the verb is the one being upgraded: it cannot
// drain, so the service is stopped and started — the forced restart the old unit
// path performed, minus the transient unit and the health check.
async function restartServiceOrSay(
  config: RelayConfig,
  deps: CommandDeps = {},
  reason: string = "daemon too old for this verb",
): Promise<string> {
  const svc = deps.service ?? serviceFor(config);
  const status = await svc.status();
  if (!status.installed)
    return `${reason}; no service installed — upgrade the package, then \`agent-relay up\``;
  const stopped = await svc.stop();
  if (!stopped.ok) return `${reason}; service stop failed: ${stopped.error}`;
  const started = await svc.start();
  return started.ok
    ? `${reason}; service restarted`
    : `${reason}; service start failed: ${started.error}`;
}

async function restartCommand(
  { verb, flags }: ParsedCommand,
  config: RelayConfig,
  deps: CommandDeps = {},
) {
  const io = ioOf(deps);
  const action = verb || "restart";
  if (action === "status") {
    // The slot is the daemon's: asking the state document answers with a snapshot that
    // stopped being written when the state moved into SQLite.
    const dispatch = deps.sendCommand ?? sendCommand;
    let sent: DispatchResult | null = null;
    try {
      sent = await dispatch(config, { op: "restart-status" });
    } catch {
      sent = { delivered: false, result: null, file: "" };
    }
    if (sent?.result?.refused) {
      io.stderr.write(`refused: ${sent.result.refused}\n`);
      io.setExitCode(3);
      return;
    }
    if (!sent?.delivered) {
      io.stdout.write(`${PLATFORM}: daemon not running; no restart to report\n`);
      io.setExitCode(1);
      return;
    }
    io.stdout.write(
      `${formatRestartSlot((sent.result?.restart as RestartRecord | null | undefined) ?? null, deps.nowMs ?? Date.now())}\n`,
    );
    io.setExitCode(0);
    return;
  }
  if (action === "cancel") {
    const dispatch = deps.sendCommand ?? sendCommand;
    const identity = resolveTurnIdentity(deps);
    const by =
      identity.conversationId != null
        ? String(identity.conversationId)
        : identity.loopRoundId != null
          ? String(identity.loopRoundId)
          : "";
    let code = 0;
    let line = "";
    let sent: DispatchResult | null = null;
    try {
      sent = await dispatch(config, {
        op: "restart-cancel",
        by,
      });
    } catch {
      sent = { delivered: false, result: null, file: "" };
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
      line = `${PLATFORM}: cancelled (request ${String(sent.result?.request ?? "-")})`;
    } else {
      line = `${PLATFORM}: daemon not running; nothing to cancel`;
      code = Math.max(code, 1);
    }
    io.stdout.write(`${line}\n`);
    io.setExitCode(code);
    return;
  }
  if (action !== "restart") {
    refuse("unknown-verb", { io });
    return;
  }
  await requestRestartAll(config, flags, deps);
}

const RESTART_VERBS = [
  {
    verb: "restart",
    usage: "restart [--wait <dur>|0] [--reason <text>] [--no-trigger]",
    detail: [
      "every platform, no flag needed: one request per daemon",
      "returns as soon as the request is queued; the waiting happens in the daemon",
      "a daemon restarts once it has nothing queued or running, plus a settle window",
      "<dur> is a number and a unit: 90s, 30m, 1.5h, 1d; 0 waits with no deadline; default 0",
      "a second request replaces the first: one slot, seq grows, a positive deadline restarts",
      "the new instance posts N1002 to the system group when the requested restart finishes",
      "refuses no-supervisor: without a trigger the daemon exits 75 and nothing comes back",
      "--no-trigger sends the request anyway, for a process something else supervises",
    ],
    example: 'restart --wait 30m --reason "after the release build"',
  },
  {
    verb: "status",
    usage: "restart status",
    detail: [
      "the slot the running daemon holds: request, waited, deadline or finished rounds",
      "asks the daemon; with no daemon it says so instead of reporting an old slot",
    ],
  },
  {
    verb: "cancel",
    usage: "restart cancel",
    detail: ["drops a pending request on every platform; one already stopping is refused"],
  },
];

const RESTART_SECTIONS = [
  {
    heading: "limits",
    lines: [
      "one restart slot per platform; there is no queue to drain",
      "default wait is 0 (no deadline); a positive --wait expires if the platform never idles",
      "without a deadline the slot ends when idle, a newer request replaces it, or someone cancels",
    ],
  },
  {
    heading: "exit",
    lines: [
      "0 queued on every platform | 1 no daemon was running: the service was started, or there is nothing to start | 3 a platform refused, or no-supervisor",
    ],
  },
];

const RESTART_SUMMARY = [
  "restart the whole relay with one call: each daemon waits for its own rounds to finish",
  "the daemon decides when it is idle; the new instance posts N1002 on success",
  "no platform flag, no second entry point",
];

export function restartHelp() {
  return renderHelp({
    title: "agent-relay restart — a restart that waits for the rounds",
    summary: RESTART_SUMMARY,
    verbs: RESTART_VERBS,
    sections: RESTART_SECTIONS,
  });
}

export class RestartCommand extends CliCommand {
  constructor() {
    super({
      name: "restart",
      usage: "restart [status|cancel] …",
      summary: "restart every daemon once its rounds are done",
      page: restartHelp,
      actions: ["status", "cancel"],
      defaultAction: true,
      options: [
        ["--wait <dur>", "how long a request may wait, 0 waits with no deadline"],
        ["--reason <text>", "the reason, carried into the notice"],
        [
          "--no-trigger",
          "restart even without an installed trigger: something else must pull the daemon back",
        ],
      ],
    });
  }
  run(parsed: ParsedCommand, config: RelayConfig, deps: CommandDeps) {
    return restartCommand(parsed, config, deps);
  }
}

export const restart = new RestartCommand();
