#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createConfig } from "../infra/config.mjs";
import { createLog } from "../infra/shared/log.mjs";
import { runMain } from "./command.mjs";
import { serveDescriptor } from "./serve.mjs";
import { downDescriptor, serviceDescriptor, statusDescriptor, upDescriptor } from "./service.mjs";
import { jobDescriptor, scheduleDescriptor, stallDescriptor } from "./jobs.mjs";
import { loopDescriptor } from "./loops.mjs";
import { restartDescriptor } from "./restart.mjs";
import { threadDescriptor } from "./threads.mjs";
import { noticeDescriptor } from "./notices.mjs";
import { soulDescriptor } from "./souls.mjs";
import { conversationDescriptor } from "./conversations.mjs";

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
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    return String(JSON.parse(readFileSync(file, "utf8")).version ?? "");
  } catch {
    return "";
  }
}

export async function main(argv = process.argv.slice(2)) {
  const log = createLog();
  const config = createConfig();
  await runMain(argv, COMMANDS, { config, log, deps: {}, version: readPackageVersion() });
}

if (import.meta.main) {
  main().catch((error) => {
    createLog()("error", "fatal", String(error?.stack ?? error));
    process.exit(1);
  });
}