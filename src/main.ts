#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openStateDb } from "./infra/sqlite/db.ts";
import type { SqliteDb } from "./storage.ts";
import { createConfig } from "./infra/config/config.ts";
import { createLog } from "./infra/logging/log.ts";
import { setLog } from "./shared/log.ts";
import { ioOf, type CliIo } from "./cli/io.ts";
import { runMain } from "./cli/main.ts";
import { errorStack } from "./shared/errors.ts";
import { serve } from "./serve.ts";

function readPackageVersion() {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return String(JSON.parse(readFileSync(file, "utf8")).version ?? "");
  } catch {
    return "";
  }
}

export async function main(argv: string[] = process.argv.slice(2), io: Partial<CliIo> = {}) {
  const config = createConfig();
  setLog(createLog());
  let db: SqliteDb | null = null;
  const dbFor = () => {
    if (db) return db;
    const stateDbFile =
      typeof config.stateDb === "function"
        ? config.stateDb()
        : (config.stateDb ?? join(config.configDir, "relay-slack.db"));
    db = openStateDb(stateDbFile);
    return db;
  };
  await runMain(argv, {
    config,
    startDaemon: serve,
    version: readPackageVersion(),
    io,
    dbFor,
  });
}

export function runCli() {
  main().catch((error) => {
    createLog()("error", "fatal", errorStack(error));
    ioOf().exit(1);
  });
}

if (import.meta.main) runCli();
