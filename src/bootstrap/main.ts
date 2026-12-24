#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createConfig } from "../infra/config/config.ts";
import { createLog } from "../infra/logging/log.ts";
import { runMain } from "../adapters/cli/engine.ts";
import { ioOf } from "../adapters/cli/io.ts";
import { COMMANDS } from "../adapters/cli/index.ts";
import { registerDaemonStarter } from "../adapters/cli/commands/serve.ts";
import { serve } from "./serve.ts";

registerDaemonStarter(serve);

function readPackageVersion() {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    return String(JSON.parse(readFileSync(file, "utf8")).version ?? "");
  } catch {
    return "";
  }
}

export async function main(argv = process.argv.slice(2), io: any = {}) {
  const log = createLog();
  const config = createConfig();
  await runMain(argv, COMMANDS, { config, log, deps: {}, version: readPackageVersion(), io });
}

if (import.meta.main) {
  main().catch((error) => {
    createLog()("error", "fatal", String(error?.stack ?? error));
    ioOf().exit(1);
  });
}
