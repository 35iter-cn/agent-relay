import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selfCommand } from "../shared/self.ts";
import { runCommand } from "./exec.ts";
import type {
  ServiceAdapter,
  ServiceAction,
  ServiceConfig,
  ServiceDeps,
  ServiceStatus,
} from "./types.ts";

export const UNIT_NAME = "agent-relay.service";

const LOGIN_SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh"]);
const SAFE_ARG = /^[A-Za-z0-9_./@+-]+$/;

/** A shell the platform can start us through, or null when it is not one we know. */
export function loginShell(shell: unknown): string | null {
  if (typeof shell !== "string" || !shell.startsWith("/")) return null;
  return LOGIN_SHELLS.has(shell.slice(shell.lastIndexOf("/") + 1)) ? shell : null;
}

/**
 * `ExecStart` runs `$SHELL -lc 'exec <bun> <cli> serve'`: a login shell computes the
 * PATH the user's own config gives them, and `exec` hands the process — and exit 75 —
 * straight to the daemon. Paths with whitespace or quotes fall back to the direct form,
 * because the shell command is one quoted argument.
 */
export function loginShellCommand({
  execPath,
  cliPath,
  shell,
}: {
  execPath: string;
  cliPath: string;
  shell?: unknown;
}): [string, string, string] | null {
  const usable = loginShell(shell);
  if (!usable || !SAFE_ARG.test(execPath) || !SAFE_ARG.test(cliPath)) return null;
  return [usable, "-lc", `exec ${execPath} ${cliPath} serve`];
}

/**
 * The systemd user unit. With a usable login shell the command goes through it; without
 * one it is `[bun, index.ts, serve]` — never a checkout path, never a PATH guess from the
 * unit itself. No `Environment=` is written: the trigger carries no config, and the daemon
 * spells `AGENT_RELAY_PLATFORM` into its own process env at the top of `serve`.
 */
export function systemdUnit({
  execPath,
  cliPath,
  shell = null,
}: {
  execPath: string;
  cliPath: string;
  shell?: unknown;
}): string {
  const wrapped = loginShellCommand({ execPath, cliPath, shell });
  const execStart = wrapped ? `${wrapped[0]} -lc '${wrapped[2]}'` : `${execPath} ${cliPath} serve`;
  return [
    "[Unit]",
    "Description=agent-relay",
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    "Type=simple",
    "Restart=always",
    "RestartSec=5",
    "TimeoutStopSec=10",
    `ExecStart=${execStart}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** A drop-in that sets `ExecStart` overrides the unit's command; install must not clobber it. */
interface DropInDeps {
  dropInDir: string;
  readdir: (dir: string) => string[];
  read: (file: string, encoding?: BufferEncoding) => string;
}

function dropInOverride({ dropInDir, readdir, read }: DropInDeps): string | null {
  let files: string[];
  try {
    files = readdir(dropInDir).filter((name) => name.endsWith(".conf"));
  } catch {
    return null;
  }
  for (const name of files) {
    let text: string;
    try {
      text = read(join(dropInDir, name), "utf8");
    } catch {
      continue;
    }
    if (/^\s*ExecStart\s*=/m.test(text)) return join(dropInDir, name);
  }
  return null;
}

export function systemdAdapter(config: ServiceConfig, deps: ServiceDeps = {}): ServiceAdapter {
  const home = deps.home ?? config.home;
  const unitDir = deps.unitDir ?? join(home, ".config", "systemd", "user");
  const unitPath = deps.unitPath ?? join(unitDir, UNIT_NAME);
  const dropInDir = `${unitPath}.d`;
  const self = deps.selfCommand ?? selfCommand;
  const run = deps.run ?? runCommand;
  const exists = deps.exists ?? existsSync;
  const read =
    deps.read ??
    ((file: string, encoding?: BufferEncoding) => readFileSync(file, encoding ?? "utf8"));
  const write = deps.write ?? writeFileSync;
  const mkdir = deps.mkdir ?? mkdirSync;
  const readdir = deps.readdir ?? ((dir: string) => readdirSync(dir));
  const remove = deps.remove ?? rmSync;
  // systemd is the init system iff its runtime dir exists; a container or a bare env has none.
  const hasSystemd = deps.hasSystemd ?? (() => exists("/run/systemd/system"));
  const systemctl = (...args: string[]) => run(["systemctl", "--user", ...args]);

  // The template-unit deployment this package replaced: `agent-relay@<platform>.service`.
  // It stays enabled on an upgraded machine unless someone retires it, and then both
  // triggers race for the pid lock.
  const legacyUnits = () => {
    const names = new Set<string>();
    for (const dir of [unitDir, join(unitDir, "default.target.wants")]) {
      let entries: string[];
      try {
        entries = readdir(dir);
      } catch {
        continue;
      }
      for (const name of entries) if (/^agent-relay@[^/]+\.service$/.test(name)) names.add(name);
    }
    return [...names].sort();
  };

  return {
    kind: "systemd",
    async status(): Promise<ServiceStatus> {
      const installed = exists(unitPath);
      let active = false;
      if (installed) {
        const res = await systemctl("is-active", UNIT_NAME);
        active = res.code === 0;
      }
      return { kind: "systemd", installed, active, legacy: legacyUnits() };
    },
    async start(): Promise<ServiceAction> {
      const res = await systemctl("start", UNIT_NAME);
      return res.code === 0
        ? { ok: true }
        : { ok: false, error: `systemctl start: ${res.stderr.trim() || res.code}` };
    },
    async stop(): Promise<ServiceAction> {
      const res = await systemctl("stop", UNIT_NAME);
      return res.code === 0
        ? { ok: true }
        : { ok: false, error: `systemctl stop: ${res.stderr.trim() || res.code}` };
    },
    async install(): Promise<ServiceAction> {
      if (!hasSystemd()) return { ok: false, error: "no-supervisor" };
      const override = dropInOverride({ dropInDir, readdir, read });
      if (override) return { ok: false, error: "drop-in", path: override };
      const [execPath, cliPath] = self();
      const previous = exists(unitPath)
        ? (/^ExecStart=(\S+) -lc 'exec /m.exec(read(unitPath))?.[1] ?? null)
        : null;
      const wanted =
        "loginShell" in deps ? deps.loginShell : ((deps.env ?? process.env).SHELL ?? previous);
      const shell = typeof wanted === "string" && exists(wanted) ? wanted : null;
      mkdir(unitDir, { recursive: true });
      // An existing unit is copied aside before it is replaced, so a bad install is recoverable.
      if (exists(unitPath)) {
        try {
          write(`${unitPath}.bak`, read(unitPath));
        } catch {}
      }
      write(unitPath, systemdUnit({ execPath, cliPath, shell }));
      const reload = await systemctl("daemon-reload");
      if (reload.code !== 0)
        return { ok: false, error: `daemon-reload: ${reload.stderr.trim() || reload.code}` };
      const enable = await systemctl("enable", UNIT_NAME);
      if (enable.code !== 0)
        return { ok: false, error: `enable: ${enable.stderr.trim() || enable.code}` };
      return { ok: true, legacy: legacyUnits(), shell: loginShell(shell) };
    },
    async uninstall(): Promise<ServiceAction> {
      if (!exists(unitPath)) return { ok: true };
      await systemctl("disable", UNIT_NAME);
      remove(unitPath, { force: true });
      const reload = await systemctl("daemon-reload");
      return reload.code === 0
        ? { ok: true }
        : { ok: false, error: `daemon-reload: ${reload.stderr.trim() || reload.code}` };
    },
  };
}
