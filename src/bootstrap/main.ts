#!/usr/bin/env bun
import { createLog } from "../infra/logging/log.ts";
import { main } from "../adapters/cli/index.ts";
import { ioOf } from "../adapters/cli/io.ts";
import { registerDaemonStarter } from "../adapters/cli/commands/serve.ts";
import { serve } from "./serve.ts";

registerDaemonStarter(serve);

if (import.meta.main) {
  main().catch((error) => {
    createLog()("error", "fatal", String(error?.stack ?? error));
    ioOf().exit(1);
  });
}
