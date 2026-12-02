import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The daemon must hand its workers its own CLI, not whatever `agent-relay` PATH happens
 * to resolve to: a worktree daemon whose workers resolve the main checkout is missing
 * every command the branch added (2026-12-02: `thread read` answered "usage" and the
 * agents went exploring instead of reading the thread).
 */
export function relayBinDir(configDir) {
  return join(configDir, "bin");
}

export function ensureRelayShim({ configDir, cliPath = process.argv[1], execPath = process.execPath, binName = "agent-relay" } = {}) {
  const dir = relayBinDir(configDir);
  if (!configDir || !cliPath) return null;
  const file = join(dir, binName);
  const body = `#!/bin/sh\nexec ${execPath} ${cliPath} "$@"\n`;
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

export function relayShimExists({ configDir, binName = "agent-relay" } = {}) {
  return Boolean(configDir) && existsSync(join(relayBinDir(configDir), binName));
}
