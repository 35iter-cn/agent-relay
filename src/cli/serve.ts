import { existsSync, watch } from "node:fs";
import { MIGRATE_STATE_COMMAND } from "../infra/config.ts";
import { PLATFORM } from "../ports/config.ts";
import { ensurePrivateDir } from "../infra/shared/fs.ts";
import { createCore } from "../kernel/core.ts";
import { acquireInstanceLock } from "../kernel/instance-lock.ts";
import { createPlatform } from "../adapters/platforms/slack.ts";

/**
 * The daemon entrypoint. Every collaborator is injectable so the boot order — which is
 * what makes a restart safe — can be asserted without a real platform or a real timer.
 */
export async function serve(config: any, log: any, deps: any = {}) {
  const env = deps.env ?? process.env;
  // The supervisor passes no environment: the daemon spells its platform where a
  // worker reads it, so `agent-relay schedule` inside a worker is a relay round.
  if (!env.AGENT_RELAY_PLATFORM) env.AGENT_RELAY_PLATFORM = PLATFORM;
  const on = deps.on ?? ((event: any, handler: any) => process.on(event, handler));
  const exit = deps.exit ?? ((code: any) => process.exit(code));
  const every = deps.setInterval ?? setInterval;
  const ensureDir = deps.ensurePrivateDir ?? ensurePrivateDir;
  const watchDir = deps.watch ?? watch;
  ensureDir(config.configDir);
  ensureDir(config.logDir);
  // the db is truth: before the first start the JSON must be imported first, otherwise it restarts from an empty db
  if (config.stateDb && !existsSync(config.stateDb())) {
    if (existsSync(config.stateFile())) {
      process.stderr.write(`state database missing: ${config.stateDb()}\nrun: ${MIGRATE_STATE_COMMAND}\n`);
      exit(1);
      return;
    }
  }
  const lock = (deps.acquireLock ?? acquireInstanceLock)({ dir: config.configDir });
  if (!lock) {
    log("error", "serve-lock", `another instance already serves ${PLATFORM} (${config.configDir})`);
    exit(1);
    return;
  }
  const release = () => lock.release();
  /**
   * The signal handlers and `exit` both flush this process's coalescing window: a
   * restart must never come back to a snapshot older than what was already delivered.
   */
  let core: any = null;
  let watcher: any = null;
  const shutdown = () => {
    core?.flushState?.();
    watcher?.close?.();
    release();
  };
  on("exit", shutdown);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    on(signal, () => {
      shutdown();
      exit(0);
    });
  }
  const adapter = (deps.createPlatform ?? createPlatform)({ config, log });
  core = (deps.createCore ?? createCore)({ adapter, config });
  core.pruneLogs();
  every(() => core.pruneLogs(), 86_400_000).unref();
  const tick = () =>
    core.drainCommands()
      .then(() => core.checkRestart())
      .then(() => core.startDueJobs())
      .then(() => core.startDueDeliveries())
      .then(() => core.startDueLoops())
      .catch((error: any) => log("error", "command", String(error?.stack ?? error)));
  let wakeTimer: any = null;
  let drainChain = Promise.resolve();
  const wakeDrain = () => {
    if (wakeTimer) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      drainChain = drainChain.then(() => core.drainCommands()).catch((error: any) => log("error", "command", String(error?.stack ?? error)));
    }, 25);
    wakeTimer.unref?.();
  };
  let booted = false;
  const boot = async () => {
    if (booted) return;
    booted = true;
    every(tick, 15_000).unref();
    ensureDir(config.commandDir());
    try {
      watcher = watchDir(config.commandDir(), () => wakeDrain());
      watcher.unref?.();
    } catch {
      log("warn", "command-watch", "command directory is not watchable; the tick still drains");
    }
    try {
      await core.recover();
    } catch (error: any) {
      log("error", "recover", String(error?.stack ?? error));
    }
    tick();
  };
  await adapter.start({
    onMessage: (inbound: any) => core.handle(inbound),
    onReady: () => {
      core.onReady().catch((error: any) => log("error", "boot-notice", String(error?.stack ?? error)));
      boot().catch((error: any) => log("error", "boot", String(error?.stack ?? error)));
    },
    core,
  });
  return { core, adapter, shutdown, boot };
}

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

export const serveDescriptor = {
  name: "serve",
  usage: "serve",
  summary: "run the daemon, started by the supervisor",
  page: SERVE_PAGE,
  run: (parsed: any, config: any, log: any, deps: any) => serve(config, log, deps.serve),
};