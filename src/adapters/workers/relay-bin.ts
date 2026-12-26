import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { UAT_LIMITS_ENV } from "../../application/shared/limits.ts";
import { selfCommand } from "../shared/self.ts";

/**
 * The daemon must hand its workers its own CLI, not whatever `agent-relay` PATH happens
 * to resolve to: a worktree daemon whose workers resolve the main checkout is missing
 * every command the branch added (2026-12-02: `thread read` answered "usage" and the
 * agents went exploring instead of reading the thread).
 */
export function relayBinDir(configDir: string): string {
  return join(configDir, "bin");
}

export function shimBody({
  execPath = process.execPath,
  cliPath,
  platform = process.platform,
}: { execPath?: string; cliPath?: string; platform?: string } = {}) {
  const [exec, script] = selfCommand({ execPath, cliPath });
  if (platform === "win32") return `@echo off\r\n"${exec}" "${script}" %*\r\n`;
  return `#!/bin/sh\nexec ${exec} ${script} "$@"\n`;
}

export function ensureRelayShim({
  configDir,
  cliPath,
  execPath = process.execPath,
  binName = "agent-relay",
  platform = process.platform,
}: {
  configDir: string;
  cliPath?: string;
  execPath?: string;
  binName?: string;
  platform?: string;
}) {
  const dir = relayBinDir(configDir);
  if (!configDir) return null;
  const file = join(dir, binName);
  const target = platform === "win32" ? `${file}.cmd` : file;
  const body = shimBody({ execPath, cliPath, platform });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let current = null;
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current !== body) {
    writeFileSync(target, body, { mode: 0o700 });
    if (platform !== "win32") {
      try {
        chmodSync(target, 0o700);
      } catch {}
    }
  }
  return dir;
}

export function pathWith(
  dir: string | null | undefined,
  path: string = process.env.PATH ?? "",
  sep: string = delimiter,
): string {
  if (!dir) return path;
  return path ? `${dir}${sep}${path}` : dir;
}

export function workerEnvWithShim(
  configDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.toLowerCase() === "path") continue;
    if (name === UAT_LIMITS_ENV) continue;
    inherited[name] = value;
  }
  return {
    ...inherited,
    PATH: pathWith(ensureRelayShim({ configDir }), env.PATH),
  };
}
