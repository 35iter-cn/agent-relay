import { spawn as spawnProcess } from "node:child_process";
import {
  isLockHolderAlive,
  readLock,
  waitLockGone,
  waitForLock,
} from "../../shared/instance-lock.ts";
import { serviceFor } from "../../service/index.ts";
import { selfCommand } from "../../shared/self.ts";
import { ioOf, refuse } from "../io.ts";
import { CliCommand } from "../engine.ts";
import { renderHelp } from "../help.ts";
import { sendCommand } from "../plumbing.ts";
import type { RelayConfig } from "../../../application/contracts/config.ts";
import type { ServiceStatus } from "../../service/types.ts";
import type { WaitLockDeps } from "../../shared/instance-lock.ts";
import type { CommandDeps, ParsedCommand } from "../types.ts";

// ── up / down / status: the daemon's own lifecycle, without a supervisor's shell ──

const UP_WAIT_MS = 10_000;
const DOWN_WAIT_MS = 10_000;
const KILL_WAIT_MS = 5_000;

function serviceLine(status: ServiceStatus): string {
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
export async function upCommand(config: RelayConfig, deps: CommandDeps = {}): Promise<void> {
  const io = ioOf(deps);
  const spawn = deps.spawn ?? spawnProcess;
  const read = deps.readLock ?? readLock;
  const alive = deps.alive ?? isLockHolderAlive;
  const waitFor = deps.waitForLock ?? waitForLock;
  const svc = deps.service ?? serviceFor(config);
  const holder = read(config.configDir);
  if (holder && alive(holder)) {
    const status = await svc.status();
    const legacy = Array.isArray(status.legacy) ? status.legacy : [];
    const tail = legacy.length
      ? `\nlegacy unit still enabled: ${legacy.join(", ")} — the running daemon may not be this package`
      : "";
    io.stdout.write(`already running (pid ${holder.pid})${tail}\n`);
    io.setExitCode(0);
    return;
  }
  const status = await svc.status();
  if (status.installed) {
    const started = await svc.start();
    if (!started.ok) {
      io.stdout.write(`service start failed: ${started.error}\n`);
      io.setExitCode(1);
      return;
    }
  } else {
    const [exec, script] = selfCommand();
    const child = spawn(exec, [script, "serve"], { detached: true, stdio: "ignore" });
    child?.unref?.();
  }
  const pid = await waitFor(config.configDir, deps.waitMs ?? UP_WAIT_MS, {
    read,
    alive,
    sleep: deps.sleep,
    pollMs: deps.pollMs,
  });
  if (pid) {
    io.stdout.write(`started (pid ${pid})\n`);
    io.setExitCode(0);
    return;
  }
  io.stdout.write("did not start\n");
  io.setExitCode(1);
}

/**
 * `down`: stop the daemon. With a supervisor it stops the service (systemd's stop is
 * today's Ctrl-C: SIGTERM, and the daemon flushes on the way out). Without one the
 * daemon is asked to flush and exit on its own; SIGTERM only on timeout.
 */
export async function downCommand(config: RelayConfig, deps: CommandDeps = {}): Promise<void> {
  const io = ioOf(deps);
  const dispatch = deps.sendCommand ?? sendCommand;
  const read = deps.readLock ?? readLock;
  const alive = deps.alive ?? isLockHolderAlive;
  const gone = deps.waitLockGone ?? waitLockGone;
  const kill = deps.kill ?? ((pid: number) => process.kill(pid, "SIGTERM"));
  const svc = deps.service ?? serviceFor(config);
  const holder = read(config.configDir);
  if (!holder || !alive(holder)) {
    io.stdout.write("not running\n");
    io.setExitCode(0);
    return;
  }
  const status = await svc.status();
  if (status.installed) {
    const stopped = await svc.stop();
    if (!stopped.ok) {
      io.stdout.write(`service stop failed: ${stopped.error}\n`);
      io.setExitCode(1);
      return;
    }
  } else {
    await dispatch(config, { op: "stop" }).catch(() => ({
      delivered: false,
      result: null,
      file: "",
    }));
  }
  const waitOpts: WaitLockDeps = { read, alive, sleep: deps.sleep, pollMs: deps.pollMs };
  if (await gone(config.configDir, deps.waitMs ?? DOWN_WAIT_MS, waitOpts)) {
    io.stdout.write(`stopped (pid ${holder.pid})\n`);
    io.setExitCode(0);
    return;
  }
  try {
    kill(holder.pid);
  } catch {}
  if (await gone(config.configDir, deps.killWaitMs ?? KILL_WAIT_MS, waitOpts)) {
    io.stdout.write(`stopped (pid ${holder.pid})\n`);
    io.setExitCode(0);
    return;
  }
  io.stdout.write(`still running (pid ${holder.pid})\n`);
  io.setExitCode(1);
}

/**
 * `status`: is the daemon running, and what keeps it alive. The pid lock is process
 * identity, not state; the restart slot still asks the daemon (`restart status`).
 */
export async function statusCommand(config: RelayConfig, deps: CommandDeps = {}): Promise<void> {
  const io = ioOf(deps);
  const read = deps.readLock ?? readLock;
  const alive = deps.alive ?? isLockHolderAlive;
  const svc = deps.service ?? serviceFor(config);
  const holder = read(config.configDir);
  const running = Boolean(holder && alive(holder));
  const status = await svc.status();
  io.stdout.write(
    `${holder && running ? `running (pid ${holder.pid})` : "not running"}\n${serviceLine(status)}\n`,
  );
  io.setExitCode(running ? 0 : 1);
}

// ── service: the trigger that keeps the daemon alive, one per platform ──

async function serviceCommand(
  { verb, flags }: ParsedCommand,
  config: RelayConfig,
  deps: CommandDeps = {},
): Promise<void> {
  const io = ioOf(deps);
  const reject = (reason: string | undefined) => refuse(reason ?? "failed", { io });
  const svc = deps.service ?? serviceFor(config, deps);
  if (!verb) return reject("action-required");
  if (verb === "install") {
    const result =
      flags?.refresh === true && svc.refresh ? await svc.refresh() : await svc.install();
    if (!result.ok) {
      // A drop-in that already owns ExecStart is the user's; install refuses and names it.
      if (result.error === "drop-in") return reject(`drop-in-overrides-execstart ${result.path}`);
      return reject(result.error);
    }
    io.stdout.write(
      `installed (${svc.kind})${result.shell ? ` — through ${result.shell} -lc` : ""}\n`,
    );
    if (result.startup) io.stdout.write(`startup: ${result.startup}\n`);
    const holder = (deps.readLock ?? readLock)(config.configDir);
    const daemonRunning = Boolean(holder && (deps.alive ?? isLockHolderAlive)(holder));
    // Explicit install-stage ledger backfill; failures are non-fatal — every later open retries.
    if (deps.legacyImport && daemonRunning) {
      io.stdout.write("ledger: backfill left to the next daemon start\n");
    } else if (deps.legacyImport) {
      try {
        const backfilled = Number(deps.legacyImport(config.loopHistoryDir) ?? 0);
        io.stdout.write(
          `ledger: ${backfilled} round entr${backfilled === 1 ? "y" : "ies"} in the state db\n`,
        );
      } catch (error) {
        io.stdout.write(
          `ledger: backfill deferred (${String((error as Error)?.message ?? error)}) — retried on the next open\n`,
        );
      }
    }
    const legacy = Array.isArray(result.legacy) ? result.legacy : [];
    if (legacy.length) {
      io.stdout.write(
        `legacy unit still enabled: ${legacy.join(", ")} — retire it with \`systemctl --user disable --now ${legacy.join(" ")}\`\n`,
      );
    }
    io.setExitCode(0);
    return;
  }
  if (verb === "uninstall") {
    const result = await svc.uninstall();
    if (!result.ok) return reject(result.error);
    io.stdout.write(`uninstalled (${svc.kind})\n`);
    io.setExitCode(0);
    return;
  }
  if (verb === "status") {
    const status = await svc.status();
    io.stdout.write(`${serviceLine(status)}\n`);
    io.setExitCode(0);
    return;
  }
  reject("unknown-verb");
}

const SERVICE_VERBS = [
  {
    verb: "install",
    usage: "service install [--refresh]",
    detail: [
      "write this platform's trigger so the supervisor runs the daemon and pulls it back after a restart",
      "Linux: a systemd user unit; macOS: a LaunchAgent as your user or a LaunchDaemon when run with sudo; Windows: a logon task, or a boot S4U task when run elevated",
      "the user the trigger runs as is resolved from the installing environment (macOS sudo uses $SUDO_USER), never hardcoded",
      "Windows boot tasks use S4U: they start at boot without storing a password, with the current user's local profile but no network credentials for remote Windows-auth resources",
      "macOS LaunchDaemons run as the installing user, but FileVault and a locked login keychain can still prevent ~/.config and stored credentials from being read before first unlock",
      "Linux runs the daemon through your login shell ($SHELL -lc 'exec …'), so workers get the PATH your shell configures",
      "no usable $SHELL (unknown shell or a path with whitespace): ExecStart is the direct [bun, index.ts, serve]",
      "a login shell reads ~/.profile, not ~/.bashrc: bash keeps PATH in ~/.profile, fish in config.fish",
      "refuses when a drop-in already overrides ExecStart, or when there is no supervisor (no-supervisor)",
      "while the daemon runs, the state db is left untouched; the next daemon start migrates it and backfills the ledger",
      "--refresh keeps a running macOS or Windows trigger as it is when its entry is unchanged, and refuses when the entry moved",
      "reports a legacy `agent-relay@<platform>.service` still enabled — both triggers would race for the pid lock",
    ],
    example: "service install",
  },
  {
    verb: "uninstall",
    usage: "service uninstall",
    detail: ["remove the trigger; the daemon is left as it is"],
  },
  {
    verb: "status",
    usage: "service status",
    detail: ["what is written and whether the supervisor has it running"],
  },
];

const SERVICE_SECTIONS = [
  {
    heading: "restart",
    lines: [
      "the daemon exits 75 when asked to restart; the trigger pulls it back",
      "systemd Restart=always and launchd KeepAlive do this; on Windows the task runs a wrapper that starts serve again on 75",
      "the wrapper ends on another exit code, which is why `down` without a trigger exits 0",
      "a Windows task installed before the wrapper does not come back on its own: run `service install` again",
    ],
  },
  {
    heading: "exit",
    lines: [
      "0 installed / uninstalled / reported | 3 refused: no-supervisor or a drop-in override",
    ],
  },
];

const SERVICE_SUMMARY = [
  "the supervisor that keeps the daemon alive, one trigger per platform",
  "install writes it, restart relies on it, status reports it",
];

function serviceHelp() {
  return renderHelp({
    title: "agent-relay service — the trigger that keeps the daemon alive",
    summary: SERVICE_SUMMARY,
    verbs: SERVICE_VERBS,
    sections: SERVICE_SECTIONS,
  });
}

const UP_PAGE = [
  "agent-relay up — start the daemon if it is not already running",
  "",
  "usage:",
  "  agent-relay up",
  "",
  "  with a supervisor installed (`service install`), it starts the service;",
  "  without one, it detaches a serve of its own and waits for the pid lock",
  "  already running: prints `already running (pid N)`, exit 0",
  "",
].join("\n");

const DOWN_PAGE = [
  "agent-relay down — stop the daemon, flushing on the way out",
  "",
  "usage:",
  "  agent-relay down",
  "",
  "  with a supervisor installed, the supervisor stops it (SIGTERM, which flushes);",
  "  without one, the daemon is asked to flush and exit; SIGTERM only on timeout",
  "  not running: prints `not running`, exit 0",
  "",
].join("\n");

const STATUS_PAGE = [
  "agent-relay status — is the daemon running, and what keeps it alive",
  "",
  "usage:",
  "  agent-relay status",
  "",
  "  the pid lock is process identity, not state; the restart slot asks the daemon",
  "  exit 0 when running, 1 when not",
  "",
].join("\n");

export class UpCommand extends CliCommand {
  constructor() {
    super({
      name: "up",
      usage: "up",
      summary: "start the daemon, through the supervisor when there is one",
      page: UP_PAGE,
    });
  }
  run(_parsed: ParsedCommand, config: RelayConfig, deps: CommandDeps) {
    return upCommand(config, { ...(deps.up ?? {}), io: deps.io } as CommandDeps);
  }
}

export class DownCommand extends CliCommand {
  constructor() {
    super({
      name: "down",
      usage: "down",
      summary: "stop the daemon, flushing on the way out",
      page: DOWN_PAGE,
    });
  }
  run(_parsed: ParsedCommand, config: RelayConfig, deps: CommandDeps) {
    return downCommand(config, { ...(deps.down ?? {}), io: deps.io } as CommandDeps);
  }
}

export class StatusCommand extends CliCommand {
  constructor() {
    super({
      name: "status",
      usage: "status",
      summary: "is the daemon running, and what keeps it alive",
      page: STATUS_PAGE,
    });
  }
  run(_parsed: ParsedCommand, config: RelayConfig, deps: CommandDeps) {
    return statusCommand(config, { ...(deps.status ?? {}), io: deps.io } as CommandDeps);
  }
}

export class ServiceCommand extends CliCommand {
  constructor() {
    super({
      name: "service",
      usage: "service <install|uninstall|status>",
      summary: "the trigger that keeps the daemon alive: install, uninstall or status",
      page: serviceHelp,
      actions: ["install", "uninstall", "status"],
      options: [
        [
          "--refresh",
          "with install: keep a running macOS or Windows trigger in place when its entry is unchanged",
        ],
      ],
    });
  }
  run(parsed: ParsedCommand, config: RelayConfig, deps: CommandDeps) {
    return serviceCommand(parsed, config, {
      ...deps,
      ...(deps.service ?? {}),
      io: deps.io,
    } as CommandDeps);
  }
}

export const up = new UpCommand();
export const down = new DownCommand();
export const status = new StatusCommand();
export const service = new ServiceCommand();
export async function handleServiceCommand(
  rest: string[],
  config: RelayConfig,
  deps: CommandDeps = {},
): Promise<void> {
  const parsed = service.parse(rest, deps);
  if (!parsed) return;
  return serviceCommand(parsed, config, deps);
}
