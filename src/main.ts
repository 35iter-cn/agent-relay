#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createConfig } from "./infra/config/config.ts";
import { createLog } from "./infra/logging/log.ts";
import { runMain } from "./adapters/cli/engine.ts";
import { ioOf, type CliIo } from "./adapters/cli/io.ts";
import { errorStack } from "./domain/shared/errors.ts";
import { COMMANDS } from "./adapters/cli/index.ts";
import { registerDaemonStarter } from "./adapters/cli/commands/serve.ts";
import { serve } from "./serve.ts";

registerDaemonStarter(serve);

function readPackageVersion() {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return String(JSON.parse(readFileSync(file, "utf8")).version ?? "");
  } catch {
    return "";
  }
}

export async function main(argv: string[] = process.argv.slice(2), io: Partial<CliIo> = {}) {
  const log = createLog();
  const config = createConfig();
  await runMain(argv, COMMANDS, { config, log, deps: {}, version: readPackageVersion(), io });
}

export function runCli() {
  main().catch((error) => {
    createLog()("error", "fatal", errorStack(error));
    ioOf().exit(1);
  });
}

if (import.meta.main) runCli();
