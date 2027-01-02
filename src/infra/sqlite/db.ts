import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "../../shared/errors.ts";
import type { RelayConfig } from "../config/types.ts";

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
export function openStateDb(
  file: string = DB_FILE,
  { migrationsDir = MIGRATIONS_DIR }: { migrationsDir?: string } = {},
): Database {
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
  let version = Number(
    (db.query("PRAGMA user_version").get() as PragmaRow | null)?.user_version ?? 0,
  );
  const pending = files.filter((file) => file.number > version);
  if (pending.length === 0) return version;
  const foreignKeys = Number(
    (db.query("PRAGMA foreign_keys").get() as { foreign_keys?: number } | null)?.foreign_keys ?? 0,
  );
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    for (const file of pending) {
      const sql = readFileSync(join(migrationsDir, file.name), "utf8");
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(sql);
        const violations = db.query("PRAGMA foreign_key_check").all().length;
        if (violations > 0) throw new Error(`${violations} foreign key violation(s)`);
        db.exec(`PRAGMA user_version = ${file.number}`);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw new Error(
          `migration ${file.name} failed: ${error instanceof Error ? errorMessage(error) : String(error)}`,
        );
      }
      version = file.number;
    }
  } finally {
    db.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
  }
  return version;
}

export function schemaVersion(db: Database): number {
  return Number((db.query("PRAGMA user_version").get() as PragmaRow | null)?.user_version ?? 0);
}

export function configuredStateDbFile(config: RelayConfig): string {
  const configured = typeof config.stateDb === "function" ? config.stateDb() : config.stateDb;
  return configured ?? join(config.configDir, "relay-slack.db");
}

export function openConfiguredDb(config: RelayConfig) {
  return openStateDb(configuredStateDbFile(config));
}
