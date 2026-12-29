import { chmodSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { AUTO_UPGRADE_BACKUPS } from "../../application/shared/limits.ts";
import type { SqliteDb } from "../../storage.ts";
import { ensurePrivateDir } from "../fs/fs.ts";

export function backupStateDb(db: SqliteDb, dir: string, from: string): string {
  ensurePrivateDir(dir);
  const file = join(dir, `relay-${from.replace(/[^0-9A-Za-z.-]/g, "_")}.db`);
  const staged = `${file}.tmp`;
  rmSync(staged, { force: true });
  db.query("VACUUM INTO ?").run(staged);
  chmodSync(staged, 0o600);
  renameSync(staged, file);
  const kept = readdirSync(dir)
    .filter((name) => /^relay-.*\.db$/.test(name))
    .map((name) => join(dir, name))
    .filter((path) => path !== file)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const stale of kept.slice(AUTO_UPGRADE_BACKUPS - 1)) rmSync(stale, { force: true });
  return file;
}
