import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selfCommand } from "../shared/self.mjs";
import { runCommand } from "./exec.mjs";

export const LABEL = "agent-relay";

/**
 * The LaunchAgent plist. `ProgramArguments` is `[bun, cli.mjs, serve]`; `KeepAlive` is
 * what pulls the daemon back after it exits 75, and `ThrottleInterval` keeps launchd from
 * hammering it if it dies fast. No environment is written into the plist.
 */
export function launchdPlist({ execPath, cliPath }) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>Label</key>",
    `\t<string>${LABEL}</string>`,
    "\t<key>ProgramArguments</key>",
    "\t<array>",
    `\t\t<string>${execPath}</string>`,
    `\t\t<string>${cliPath}</string>`,
    "\t\t<string>serve</string>",
    "\t</array>",
    "\t<key>RunAtLoad</key>",
    "\t<true/>",
    "\t<key>KeepAlive</key>",
    "\t<true/>",
    "\t<key>ThrottleInterval</key>",
    "\t<integer>5</integer>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function launchdAdapter(config, deps = {}) {
  const home = deps.home ?? config.home;
  const agentDir = deps.agentDir ?? join(home, "Library", "LaunchAgents");
  const plistPath = deps.plistPath ?? join(agentDir, `${LABEL}.plist`);
  const uid = deps.uid ?? (typeof process.getuid === "function" ? process.getuid() : 501);
  const domain = `gui/${uid}`;
  const target = `${domain}/${LABEL}`;
  const self = deps.selfCommand ?? selfCommand;
  const run = deps.run ?? runCommand;
  const exists = deps.exists ?? existsSync;
  const write = deps.write ?? writeFileSync;
  const mkdir = deps.mkdir ?? mkdirSync;
  const remove = deps.remove ?? rmSync;
  const launchctl = (...args) => run(["launchctl", ...args]);

  return {
    kind: "launchd",
    async status() {
      const installed = exists(plistPath);
      let active = false;
      if (installed) {
        const res = await launchctl("print", target);
        active = res.code === 0;
      }
      return { kind: "launchd", installed, active };
    },
    async start() {
      // kickstart restarts a loaded job; a job that was booted out is bootstrapped back.
      const kick = await launchctl("kickstart", "-k", target);
      if (kick.code === 0) return { ok: true };
      const boot = await launchctl("bootstrap", domain, plistPath);
      return boot.code === 0 ? { ok: true } : { ok: false, error: `launchctl start: ${(kick.stderr || boot.stderr).trim() || kick.code}` };
    },
    async stop() {
      const res = await launchctl("bootout", target);
      return res.code === 0 ? { ok: true } : { ok: false, error: `launchctl stop: ${res.stderr.trim() || res.code}` };
    },
    async install() {
      const [execPath, cliPath] = self();
      mkdir(agentDir, { recursive: true });
      write(plistPath, launchdPlist({ execPath, cliPath }));
      const boot = await launchctl("bootstrap", domain, plistPath);
      return boot.code === 0 ? { ok: true } : { ok: false, error: `launchctl bootstrap: ${boot.stderr.trim() || boot.code}` };
    },
    async uninstall() {
      if (!exists(plistPath)) return { ok: true };
      await launchctl("bootout", target);
      remove(plistPath, { force: true });
      return { ok: true };
    },
  };
}