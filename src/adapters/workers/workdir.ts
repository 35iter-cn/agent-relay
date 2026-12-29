import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { log } from "../../application/shared/log.ts";

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function usableWorkdir(cwd: string | undefined): string | undefined {
  if (cwd === undefined || isDirectory(cwd)) return cwd;
  const fallback = tmpdir();
  log("warn", "workdir-fallback", cwd, "->", fallback);
  return fallback;
}
