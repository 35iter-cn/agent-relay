#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Cli } from "./adapters/cli/index.ts";
import {
  createRoundHistoryRepository,
  importLegacyLedger,
} from "./adapters/persistence/round-history.ts";
import { identityForHarnessSession } from "./adapters/persistence/queries.ts";
import { openStateDb } from "./infra/sqlite/db.ts";
import type { SqliteDb } from "./storage.ts";
import { createConfig } from "./infra/config/config.ts";
import { createLog } from "./infra/logging/log.ts";
import { setLog } from "./application/shared/log.ts";
import { ioOf, type CliIo } from "./adapters/cli/io.ts";
import { errorStack } from "./domain/shared/errors.ts";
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
  // The composition root owns the state-db handle; commands get read-only queries and the ledger
  // backfill through it. Opened lazily so commands that never touch history pay nothing.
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
  await new Cli({
    config,
    startDaemon: serve,
    version: readPackageVersion(),
    io,
    history: {
      findRound: (runId: unknown) => createRoundHistoryRepository(dbFor()).findRound(runId),
      listRounds: (loopId: string, options?: { limit?: number }) =>
        createRoundHistoryRepository(dbFor()).listRounds(loopId, options),
    },
    legacyImport: (dir: string) => importLegacyLedger(dbFor(), dir),
    identity: {
      forHarnessSession: (sessionId: string) => identityForHarnessSession(dbFor(), sessionId),
    },
  }).run(argv);
}

export function runCli() {
  main().catch((error) => {
    createLog()("error", "fatal", errorStack(error));
    ioOf().exit(1);
  });
}

if (import.meta.main) runCli();
