import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selfCommand } from "../shared/self.mjs";
import { runCommand } from "./exec.mjs";

export const UNIT_NAME = "agent-relay.service";

/**
 * The systemd user unit. `ExecStart` is `[bun, cli.mjs, serve]` — the runtime and the
 * package's own cli, never a checkout path and never a PATH guess. No `Environment=` is
 * written: the trigger carries no config and no environment, and the daemon spells
 * `AGENT_RELAY_PLATFORM` into its own process env at the top of `serve`.
 */
export function systemdUnit({ execPath, cliPath }) {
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
    `ExecStart=${execPath} ${cliPath} serve`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** A drop-in that sets `ExecStart` overrides the unit's command; install must not clobber it. */
function dropInOverride({ dropInDir, readdir, read }) {
  let files;
  try {
    files = readdir(dropInDir).filter((name) => name.endsWith(".conf"));
  } catch {
    return null;
  }
  for (const name of files) {
    let text;
    try {
      text = read(join(dropInDir, name), "utf8");
    } catch {
      continue;
    }
    if (/^\s*ExecStart\s*=/m.test(text)) return join(dropInDir, name);
  }
  return null;
}

export function systemdAdapter(config, deps = {}) {
  const home = deps.home ?? config.home;
  const unitDir = deps.unitDir ?? join(home, ".config", "systemd", "user");
  const unitPath = deps.unitPath ?? join(unitDir, UNIT_NAME);
  const dropInDir = `${unitPath}.d`;
  const self = deps.selfCommand ?? selfCommand;
  const run = deps.run ?? runCommand;
  const exists = deps.exists ?? existsSync;
  const read = deps.read ?? readFileSync;
  const write = deps.write ?? writeFileSync;
  const mkdir = deps.mkdir ?? mkdirSync;
  const readdir = deps.readdir ?? readdirSync;
  const remove = deps.remove ?? rmSync;
  // systemd is the init system iff its runtime dir exists; a container or a bare env has none.
  const hasSystemd = deps.hasSystemd ?? (() => exists("/run/systemd/system"));
  const systemctl = (...args) => run(["systemctl", "--user", ...args]);

  // The template-unit deployment this package replaced: `agent-relay@<platform>.service`.
  // It stays enabled on an upgraded machine unless someone retires it, and then both
  // triggers race for the pid lock.
  const legacyUnits = () => {
    const names = new Set();
    for (const dir of [unitDir, join(unitDir, "default.target.wants")]) {
      let entries;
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
    async status() {
      const installed = exists(unitPath);
      let active = false;
      if (installed) {
        const res = await systemctl("is-active", UNIT_NAME);
        active = res.code === 0;
      }
      return { kind: "systemd", installed, active, legacy: legacyUnits() };
    },
    async start() {
      const res = await systemctl("start", UNIT_NAME);
      return res.code === 0 ? { ok: true } : { ok: false, error: `systemctl start: ${res.stderr.trim() || res.code}` };
    },
    async stop() {
      const res = await systemctl("stop", UNIT_NAME);
      return res.code === 0 ? { ok: true } : { ok: false, error: `systemctl stop: ${res.stderr.trim() || res.code}` };
    },
    async install() {
      if (!hasSystemd()) return { ok: false, error: "no-supervisor" };
      const override = dropInOverride({ dropInDir, readdir, read });
      if (override) return { ok: false, error: "drop-in", path: override };
      const [execPath, cliPath] = self();
      mkdir(unitDir, { recursive: true });
      // An existing unit is copied aside before it is replaced, so a bad install is recoverable.
      if (exists(unitPath)) {
        try {
          write(`${unitPath}.bak`, read(unitPath));
        } catch {}
      }
      write(unitPath, systemdUnit({ execPath, cliPath }));
      const reload = await systemctl("daemon-reload");
      if (reload.code !== 0) return { ok: false, error: `daemon-reload: ${reload.stderr.trim() || reload.code}` };
      const enable = await systemctl("enable", UNIT_NAME);
      if (enable.code !== 0) return { ok: false, error: `enable: ${enable.stderr.trim() || enable.code}` };
      return { ok: true, legacy: legacyUnits() };
    },
    async uninstall() {
      if (!exists(unitPath)) return { ok: true };
      await systemctl("disable", UNIT_NAME);
      remove(unitPath, { force: true });
      const reload = await systemctl("daemon-reload");
      return reload.code === 0 ? { ok: true } : { ok: false, error: `daemon-reload: ${reload.stderr.trim() || reload.code}` };
    },
  };
}