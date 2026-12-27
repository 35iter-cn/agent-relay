import type { Log, RelayConfig } from "../../../application/contracts/config.ts";
import { CliCommand } from "../engine.ts";
import type { CommandDeps, DaemonStarter, ParsedCommand } from "../types.ts";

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

export class ServeCommand extends CliCommand {
  constructor(private readonly starter?: DaemonStarter) {
    super({
      name: "serve",
      usage: "serve",
      summary: "run the daemon, started by the supervisor",
      page: SERVE_PAGE,
    });
  }

  run(_parsed: ParsedCommand, config: RelayConfig, log: Log, deps: CommandDeps) {
    const start = deps.startDaemon ?? this.starter;
    if (!start) throw new Error("daemon starter is not registered");
    return start(config, log, { ...(deps.serve ?? {}), io: deps.io });
  }
}
