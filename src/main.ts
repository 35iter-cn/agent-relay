#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Cli } from "./adapters/cli/engine.ts";
import { createConfig } from "./infra/config/config.ts";
import { createLog } from "./infra/logging/log.ts";
import { setLog } from "./application/shared/log.ts";
import { ioOf, type CliIo } from "./adapters/cli/io.ts";
import { errorStack } from "./domain/shared/errors.ts";
import { COMMANDS } from "./adapters/cli/index.ts";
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
  await new Cli({
    commands: COMMANDS,
    config,
    deps: { startDaemon: serve },
    version: readPackageVersion(),
    io,
  }).run(argv);
}

export function runCli() {
  main().catch((error) => {
    createLog()("error", "fatal", errorStack(error));
    ioOf().exit(1);
  });
}

if (import.meta.main) runCli();
