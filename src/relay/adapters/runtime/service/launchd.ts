import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo as osUserInfo } from "node:os";
import { join } from "node:path";
import { selfCommand } from "../../../../shared/self.ts";
import { runCommand } from "./exec.ts";
import type {
  ServiceAdapter,
  ServiceAction,
  ServiceConfig,
  ServiceDeps,
  ServiceStatus,
} from "./types.ts";

export const LABEL = "agent-relay";

function xmlEscape(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * The launchd plist. `ProgramArguments` is `[bun, index.ts, serve]`; `KeepAlive` is
 * what pulls the daemon back after it exits 75, and `ThrottleInterval` keeps launchd from
 * hammering it if it dies fast. No environment is written into the plist. A system-level
 * LaunchDaemon names the dynamically resolved user it should run as with `UserName`.
 */
export function launchdPlist({
  execPath,
  cliPath,
  user = "",
}: {
  execPath: string;
  cliPath: string;
  user?: string;
}): string {
  const userLines = user ? ["\t<key>UserName</key>", `\t<string>${xmlEscape(user)}</string>`] : [];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>Label</key>",
    `\t<string>${LABEL}</string>`,
    "\t<key>ProgramArguments</key>",
    "\t<array>",
    `\t\t<string>${xmlEscape(execPath)}</string>`,
    `\t\t<string>${xmlEscape(cliPath)}</string>`,
    "\t\t<string>serve</string>",
    "\t</array>",
    ...userLines,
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

export function launchdAdapter(config: ServiceConfig, deps: ServiceDeps = {}): ServiceAdapter {
  const home = deps.home ?? config.home;
  const agentDir = deps.agentDir ?? join(home, "Library", "LaunchAgents");
  const plistPath = deps.plistPath ?? join(agentDir, `${LABEL}.plist`);
  const systemDir = deps.systemDir ?? "/Library/LaunchDaemons";
  const systemPlistPath = deps.systemPlistPath ?? join(systemDir, `${LABEL}.plist`);
  const uid = deps.uid ?? (typeof process.getuid === "function" ? process.getuid() : 501);
  const env = deps.env ?? process.env;
  const currentUserName = () => deps.user ?? (deps.userInfo ?? osUserInfo)().username;
  const targetUser = () => {
    if (deps.user) return deps.user;
    if (uid === 0) {
      const sudoUser = String(env.SUDO_USER ?? "").trim();
      if (sudoUser) return sudoUser;
    }
    return currentUserName();
  };
  const self = deps.selfCommand ?? selfCommand;
  const run = deps.run ?? runCommand;
  const exists = deps.exists ?? existsSync;
  const write = deps.write ?? writeFileSync;
  const mkdir = deps.mkdir ?? mkdirSync;
  const remove = deps.remove ?? rmSync;
  const launchctl = (...args: string[]) => run(["launchctl", ...args]);
  const installedPath = () => {
    if (exists(systemPlistPath)) return systemPlistPath;
    if (exists(plistPath)) return plistPath;
    return uid === 0 ? systemPlistPath : plistPath;
  };
  const jobFor = (path: string) =>
    path === systemPlistPath
      ? { domain: "system", target: `system/${LABEL}` }
      : { domain: `gui/${uid}`, target: `gui/${uid}/${LABEL}` };

  const read =
    deps.read ??
    ((file: string, encoding?: BufferEncoding) => readFileSync(file, encoding ?? "utf8"));

  const adapter: ServiceAdapter = {
    kind: "launchd",
    async status(): Promise<ServiceStatus> {
      const path = installedPath();
      const installed = exists(path);
      let active = false;
      if (installed) {
        const { target } = jobFor(path);
        const res = await launchctl("print", target);
        active = res.code === 0;
      }
      return { kind: "launchd", installed, active };
    },
    async start(): Promise<ServiceAction> {
      // kickstart restarts a loaded job; a job that was booted out is bootstrapped back.
      const path = installedPath();
      const { domain, target } = jobFor(path);
      const kick = await launchctl("kickstart", "-k", target);
      if (kick.code === 0) return { ok: true };
      const boot = await launchctl("bootstrap", domain, path);
      return boot.code === 0
        ? { ok: true }
        : {
            ok: false,
            error: `launchctl start: ${(kick.stderr || boot.stderr).trim() || kick.code}`,
          };
    },
    async stop(): Promise<ServiceAction> {
      const { target } = jobFor(installedPath());
      const res = await launchctl("bootout", target);
      return res.code === 0
        ? { ok: true }
        : { ok: false, error: `launchctl stop: ${res.stderr.trim() || res.code}` };
    },
    async install(): Promise<ServiceAction> {
      const [execPath, cliPath] = self();
      const system = uid === 0;
      const path = system ? systemPlistPath : plistPath;
      const dir = system ? systemDir : agentDir;
      const user = targetUser();
      mkdir(dir, { recursive: true });
      write(path, launchdPlist({ execPath, cliPath, user: system ? user : undefined }));
      const { domain } = jobFor(path);
      const boot = await launchctl("bootstrap", domain, path);
      if (boot.code !== 0)
        return {
          ok: false,
          error: `launchctl bootstrap: ${(boot.stderr || "").trim() || boot.code}`,
        };
      return {
        ok: true,
        boot: system,
        user,
        startup: system ? `boot (LaunchDaemon) as ${user}` : `login (LaunchAgent) as ${user}`,
      };
    },
    async refresh(): Promise<ServiceAction> {
      const path = installedPath();
      if (!exists(path)) return adapter.install();
      const [execPath, cliPath] = self();
      const current = read(path, "utf8");
      const entry = `<string>${xmlEscape(execPath)}</string>\n\t\t<string>${xmlEscape(cliPath)}</string>`;
      if (!current.includes(entry)) return { ok: false, error: `launchd-entry-changed ${path}` };
      return { ok: true, startup: "unchanged" };
    },
    async uninstall(): Promise<ServiceAction> {
      const path = installedPath();
      if (!exists(path)) return { ok: true };
      const { target } = jobFor(path);
      await launchctl("bootout", target);
      remove(path, { force: true });
      return { ok: true };
    },
  };
  return adapter;
}
