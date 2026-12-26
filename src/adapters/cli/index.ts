import { serveDescriptor } from "./commands/serve.ts";
import {
  downDescriptor,
  serviceDescriptor,
  statusDescriptor,
  upDescriptor,
} from "./commands/service.ts";
import { jobDescriptor, scheduleDescriptor, stallDescriptor } from "./commands/jobs.ts";
import { loopDescriptor } from "./commands/loops.ts";
import { restartDescriptor } from "./commands/restart.ts";
import { threadDescriptor } from "./commands/threads.ts";
import { noticeDescriptor } from "./commands/notices.ts";
import { soulDescriptor } from "./commands/souls.ts";
import { conversationDescriptor } from "./commands/conversations.ts";
import type { CommandDescriptor } from "./types.ts";

export const COMMANDS: CommandDescriptor[] = [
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
