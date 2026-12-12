import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selfCommand } from "./self.mjs";

/**
 * The daemon must hand its workers its own CLI, not whatever `agent-relay` PATH happens
 * to resolve to: a worktree daemon whose workers resolve the main checkout is missing
 * every command the branch added (2026-12-02: `thread read` answered "usage" and the
 * agents went exploring instead of reading the thread).
 */
export function relayBinDir(configDir) {
  return join(configDir, "bin");
}

export function ensureRelayShim({ configDir, cliPath, execPath = process.execPath, binName = "agent-relay" } = {}) {
  const dir = relayBinDir(configDir);
  if (!configDir) return null;
  const [exec, script] = selfCommand({ execPath, cliPath });
  const file = join(dir, binName);
  const body = `#!/bin/sh\nexec ${exec} ${script} "$@"\n`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let current = null;
  try {
    current = readFileSync(file, "utf8");
  } catch {}
  if (current !== body) {
    writeFileSync(file, body, { mode: 0o700 });
    try {
      chmodSync(file, 0o700);
    } catch {}
  }
  return dir;
}

export function pathWith(dir, path = process.env.PATH ?? "") {
  if (!dir) return path;
  return path ? `${dir}:${path}` : dir;
}
