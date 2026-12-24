#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createConfig } from "../../infra/config/config.ts";
import { createLog } from "../../infra/logging/log.ts";
import { runMain } from "./engine.ts";
import { ioOf } from "./io.ts";
import { serveDescriptor } from "./commands/serve.ts";
import { downDescriptor, serviceDescriptor, statusDescriptor, upDescriptor } from "./commands/service.ts";
import { jobDescriptor, scheduleDescriptor, stallDescriptor } from "./commands/jobs.ts";
import { loopDescriptor } from "./commands/loops.ts";
import { restartDescriptor } from "./commands/restart.ts";
import { threadDescriptor } from "./commands/threads.ts";
import { noticeDescriptor } from "./commands/notices.ts";
import { soulDescriptor } from "./commands/souls.ts";
import { conversationDescriptor } from "./commands/conversations.ts";

// One place lists every command, and each entry carries everything about it — page,
// actions, options, handler. The index page and the dispatcher read this same list, so
// the two can never disagree. Order here is the index page's order.
export const COMMANDS = [
  serveDescriptor,
  upDescriptor,
  downDescriptor,
  statusDescriptor,
  jobDescriptor,
  scheduleDescriptor,
  loopDescriptor,
  restartDescriptor,
  serviceDescriptor,
  threadDescriptor,
  noticeDescriptor,
  soulDescriptor,
  conversationDescriptor,
  stallDescriptor,
];

/** The version the package landed with: package.json sits next to src/, read from disk, never guessed. */
function readPackageVersion() {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "package.json");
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

