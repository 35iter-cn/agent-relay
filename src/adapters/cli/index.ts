import { ServeCommand } from "./commands/serve.ts";
import { up, down, status, service } from "./commands/service.ts";
import { job, schedule, stall } from "./commands/jobs.ts";
import { loop } from "./commands/loops.ts";
import { restart } from "./commands/restart.ts";
import { thread } from "./commands/threads.ts";
import { notice } from "./commands/notices.ts";
import { soul } from "./commands/souls.ts";
import { conversation } from "./commands/conversations.ts";
import type { CliCommand } from "./engine.ts";

export const COMMANDS: CliCommand[] = [
  new ServeCommand(),
  up,
  down,
  status,
  job,
  schedule,
  loop,
  restart,
  service,
  thread,
  notice,
  soul,
  conversation,
  stall,
];

export type { CliCommand };
