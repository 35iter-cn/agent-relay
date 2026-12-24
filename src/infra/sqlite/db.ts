import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "../../domain/shared/errors.ts";

/** The one state file; sits next to relay-slack.json in the config dir. */
export const DB_FILE = "relay-slack.db";

interface PragmaRow {
  user_version?: number | string;
}

export const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

/**
 * PRAGMAs belong to the connection, not to a migration: `journal_mode` cannot be set
 * inside a transaction, and a migration is one transaction. `foreign_keys` is on so a
 * bad import fails loudly instead of writing the 389 orphans the JSON document had.
 */
export function openStateDb(file: string = DB_FILE, { migrationsDir = MIGRATIONS_DIR }: { migrationsDir?: string } = {}): Database {
  const db = new Database(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  applyMigrations(db, migrationsDir);
  return db;
}

/** `001-initial.sql` → 1. Anything that does not look like a migration is ignored. */
export function migrationNumber(name: unknown): number | null {
  const match = /^(\d+)-[a-z0-9-]+\.sql$/.exec(String(name ?? ""));
  return match ? Number(match[1]) : null;
}

/**
 * Apply every migration numbered above `PRAGMA user_version`, in order, one transaction
 * each. A failure rolls that file back and leaves the version untouched, so the next
 * boot retries the same file instead of skipping past a half-applied schema.
 */
export function applyMigrations(db: Database, migrationsDir: string = MIGRATIONS_DIR): number {
  const files = readdirSync(migrationsDir)
    .map((name) => ({ name, number: migrationNumber(name) }))
    .filter((entry): entry is { name: string; number: number } => entry.number !== null)
    .sort((a, b) => a.number - b.number);
  let version = Number((db.query("PRAGMA user_version").get() as PragmaRow | null)?.user_version ?? 0);
  for (const file of files) {
    if (file.number <= version) continue;
    const sql = readFileSync(join(migrationsDir, file.name), "utf8");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${file.number}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`migration ${file.name} failed: ${error instanceof Error ? errorMessage(error) : String(error)}`);
    }
    version = file.number;
  }
  return version;
}

export function schemaVersion(db: Database): number {
  return Number((db.query("PRAGMA user_version").get() as PragmaRow | null)?.user_version ?? 0);
}
