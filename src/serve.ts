import { watch } from "node:fs";
import { join } from "node:path";
import { PLATFORM, type RelayConfig } from "./application/contracts/config.ts";
import { log, setLog, type Log } from "./application/shared/log.ts";
import { ensurePrivateDir } from "./infra/fs/fs.ts";
import { createCore } from "./wire.ts";
import {
  parseUatLimits,
  formatUatLimits,
  uatCoreDeps,
  UAT_LIMITS_ENV,
} from "./infra/config/uat-limits.ts";
import { acquireInstanceLock } from "./adapters/shared/instance-lock.ts";
import { createPlatform } from "./adapters/slack/platform.ts";
import { createWorkerFactory } from "./adapters/workers/factory.ts";
import { openStateDb } from "./infra/sqlite/db.ts";
import { appendDailyJsonl, createLog } from "./infra/logging/log.ts";
import { createRepositories } from "./adapters/persistence/repositories.ts";
import type { SqliteDb } from "./storage.ts";
import type { InboundDelivery } from "./application/contracts/messaging.ts";
import { ConfigError } from "./application/contracts/config.ts";
import { ioOf, type CliIo } from "./adapters/cli/io.ts";
import { errorMessage, errorStack } from "./domain/shared/errors.ts";
import { createUpgradeHost, isGlobalInstall } from "./adapters/upgrade/github-release.ts";
import { backupStateDb } from "./infra/sqlite/backup.ts";
import { PACKAGE_DIR } from "./infra/config/config.ts";
import type { UpgradeHost } from "./application/contracts/upgrade.ts";

/**
 * The daemon entrypoint. Every collaborator is injectable so the boot order — which is
 * what makes a restart safe — can be asserted without a real platform or a real timer.
 */

// Delay of the ref'd anchor interval armed when an idle daemon's event loop empties;
// Bun exits 0 on an empty loop, and an unref'd anchor would leave it empty again at once.
const DRAIN_ANCHOR_MS = 60_000;

export interface ServeDeps {
  env?: NodeJS.ProcessEnv;
  on?: (event: string, handler: (...args: unknown[]) => void) => unknown;
  io?: Partial<CliIo>;
  exit?: (code: number) => void;
  setInterval?: (fn: () => void, ms: number) => { unref?: () => void };
  ensurePrivateDir?: (dir: string) => unknown;
  watch?: (path: string, listener: () => void) => { close?: () => void; unref?: () => void };
  acquireLock?: (opts: { dir: string }) => { release: () => void } | null;
  db?: SqliteDb | null;
  repos?: ReturnType<typeof createRepositories> | null;
  createPlatform?: typeof createPlatform;
  createCore?: typeof createCore;
  log?: Log;
  upgradeHost?: UpgradeHost | null;
}

export async function serve(config: RelayConfig, deps: ServeDeps = {}) {
  // The detailed stream mirrors to disk in code so every supervisor leaves a trail —
  // launchd plists discard stderr, `up` spawns with stdio ignored, schtasks captures nothing.
  const platformLogDir = join(config.logDir, PLATFORM);
  setLog(deps.log ?? createLog({ dir: platformLogDir }));
  const env = deps.env ?? process.env;
  // The supervisor passes no environment: the daemon spells its platform where a
  // worker reads it, so `agent-relay schedule` inside a worker is a relay round.
  if (!env.AGENT_RELAY_PLATFORM) env.AGENT_RELAY_PLATFORM = PLATFORM;
  const on =
    deps.on ??
    ((event: string, handler: (...args: unknown[]) => void) => process.on(event, handler));
  const io = ioOf(deps);
  const exit = deps.exit ?? ((code: number) => io.exit(code));
  const every = deps.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  let uatLimits;
  try {
    uatLimits = parseUatLimits(env[UAT_LIMITS_ENV]);
  } catch (error) {
    log("error", "uat-limits", errorMessage(error));
    exit(1);
    return;
  }
  if (Object.keys(uatLimits).length)
    log("warn", "uat-limits", "active", formatUatLimits(uatLimits));
  const tickMs = uatLimits.tickMs ?? 15_000;
  const ensureDir = deps.ensurePrivateDir ?? ensurePrivateDir;
  const watchDir = deps.watch ?? ((path: string, listener: () => void) => watch(path, listener));
  ensureDir(config.configDir);
  ensureDir(config.logDir);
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
  let watcher: { close?: () => void; unref?: () => void } | null = null;
  const shutdown = () => {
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
  // An idle daemon can empty its event loop — e.g. between a socket close and the next
  // connect — and Bun would then exit 0 without a word. Log it once and anchor the loop.
  let drainAnchored = false;
  on("beforeExit", () => {
    if (drainAnchored) return;
    drainAnchored = true;
    log("warn", "loop-drained", "the event loop emptied while idle; anchoring to stay up");
    appendDailyJsonl(platformLogDir, { event: "loop-drained" });
    every(() => {}, DRAIN_ANCHOR_MS);
  });
  const dbFile = typeof config.stateDb === "function" ? config.stateDb() : (config.stateDb ?? null);
  const db = deps.db ?? (dbFile ? openStateDb(dbFile) : null);
  const repos = deps.repos ?? (db ? createRepositories(db) : null);
  const adapter = (deps.createPlatform ?? createPlatform)({ config, deps: { repos } });
  const upgradeHost =
    deps.upgradeHost !== undefined
      ? deps.upgradeHost
      : db && config.autoUpgrade !== false && isGlobalInstall(PACKAGE_DIR)
        ? createUpgradeHost(config, {
            packageDir: PACKAGE_DIR,
            backupState: (from) => backupStateDb(db, join(config.configDir, "backups"), from),
          })
        : null;
  const core = (deps.createCore ?? createCore)({
    adapter,
    config,
    deps: {
      db,
      repos,
      workerFactoryForKind: createWorkerFactory,
      upgradeHost,
      ...uatCoreDeps(uatLimits),
    },
  });
  core.pruneLogs();
  every(() => core.pruneLogs(), 86_400_000).unref?.();
  const tick = () =>
    core
      .drainCommands()
      .then(() => core.checkRestart())
      .then(() => core.startDueJobs())
      .then(() => core.startDueDeliveries())
      .then(() => core.startDueLoops())
      .then(() => {
        if (upgradeHost)
          core.checkUpgrade().catch((error) => log("warn", "auto-upgrade", errorMessage(error)));
      })
      .catch((error) => log("error", "command", errorStack(error)));
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let drainChain: Promise<unknown> = Promise.resolve();
  const wakeDrain = () => {
    if (wakeTimer) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      drainChain = drainChain
        .then(() => core.drainCommands())
        .then(() => core.checkRestart())
        .catch((error) => log("error", "command", errorStack(error)));
    }, 25);
    wakeTimer.unref?.();
  };
  let booted = false;
  const boot = async () => {
    if (booted) return;
    booted = true;
    every(tick, tickMs).unref?.();
    ensureDir(config.commandDir());
    try {
      watcher = watchDir(config.commandDir(), () => wakeDrain());
      watcher.unref?.();
    } catch {
      log("warn", "command-watch", "command directory is not watchable; the tick still drains");
    }
    try {
      await core.recover();
    } catch (error) {
      log("error", "recover", errorStack(error));
    }
    tick();
  };
  try {
    await adapter.start({
      onMessage: async (inbound: InboundDelivery) => {
        await core.handle(inbound);
      },
      onSessionStopped: async (stop) => {
        await core.stopSession(stop);
      },
      onReady: () => {
        core.onReady().catch((error) => log("error", "boot-notice", errorStack(error)));
        boot().catch((error) => log("error", "boot", errorStack(error)));
      },
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      log("error", "config", String(errorMessage(error)));
      shutdown();
      exit(1);
      return { core, adapter, shutdown, boot };
    }
    throw error;
  }
  return { core, adapter, shutdown, boot };
}
