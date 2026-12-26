import type { Log, RelayConfig } from "../../../application/contracts/config.ts";
import type { CommandDeps, CommandDescriptor, DaemonStarter, ParsedCommand } from "../types.ts";

const SERVE_PAGE = [
  "agent-relay serve — one platform's daemon, in the foreground",
  "",
  "usage:",
  "  agent-relay serve",
  "",
  "  a supervisor starts it and restarts it; the CLI never does",
  "  AGENT_RELAY_PLATFORM is the same platform, spelled where a daemon reads it",
  "",
].join("\n");

let daemonStarter: DaemonStarter | null = null;

export function registerDaemonStarter(starter: DaemonStarter): void {
  daemonStarter = starter;
}

export const serveDescriptor: CommandDescriptor = {
  name: "serve",
  usage: "serve",
  summary: "run the daemon, started by the supervisor",
  page: SERVE_PAGE,
  run: (_parsed: ParsedCommand, config: RelayConfig, log: Log, deps: CommandDeps) => {
    const start = deps.startDaemon ?? daemonStarter;
    if (!start) throw new Error("daemon starter is not registered");
    return start(config, log, { ...(deps.serve ?? {}), io: deps.io });
  },
};
