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

let daemonStarter: ((config: any, log: any, deps: any) => any) | null = null;

export function registerDaemonStarter(starter: (config: any, log: any, deps: any) => any) {
  daemonStarter = starter;
}

export const serveDescriptor = {
  name: "serve",
  usage: "serve",
  summary: "run the daemon, started by the supervisor",
  page: SERVE_PAGE,
  run: (parsed: any, config: any, log: any, deps: any) => {
    const start = deps.startDaemon ?? daemonStarter;
    if (!start) throw new Error("daemon starter is not registered");
    return start(config, log, { ...(deps.serve ?? {}), io: deps.io });
  },
};
