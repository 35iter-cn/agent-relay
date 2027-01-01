import { watch } from "node:fs";
import { join } from "node:path";
import { PLATFORM, ConfigError, type RelayConfig } from "./infra/config/types.ts";
import { log, setLog, type Log } from "./shared/log.ts";
import { ensurePrivateDir } from "./infra/fs/fs.ts";
import { createRelay } from "./composition.ts";
import {
  parseUatLimits,
  formatUatLimits,
  uatCoreDeps,
  UAT_LIMITS_ENV,
} from "./infra/config/uat-limits.ts";
import { acquireInstanceLock } from "./operations/instance-lock.ts";
import { createSlackPlatform } from "./slack/platform.ts";
import { createSlackState } from "./slack/state.ts";
import { createWorkerFactory } from "./workers/factory.ts";
import { openStateDb } from "./infra/sqlite/db.ts";
import { appendDailyJsonl, createLog } from "./infra/logging/log.ts";
import type { SqliteDb } from "./storage.ts";
import type { InboundDelivery } from "./shared/messaging.ts";
import { ioOf, type CliIo } from "./cli/io.ts";
import { errorMessage, errorStack } from "./shared/errors.ts";
import { createUpgradeHost, isGlobalInstall } from "./operations/upgrade-host.ts";
import { backupStateDb } from "./infra/sqlite/backup.ts";
import { PACKAGE_DIR } from "./infra/config/config.ts";
import type { UpgradeHost } from "./operations/upgrade-types.ts";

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
  createPlatform?: typeof createSlackPlatform;
  createRelay?: typeof createRelay;
  log?: Log;
  upgradeHost?: UpgradeHost | null;
}

export async function serve(config: RelayConfig, deps: ServeDeps = {}) {
  const platformLogDir = join(config.logDir, PLATFORM);
  setLog(deps.log ?? createLog({ dir: platformLogDir }));
  const env = deps.env ?? process.env;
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
  const slackState = db ? createSlackState(db) : null;
  const adapter = (deps.createPlatform ?? createSlackPlatform)({
    config,
    deps: { repos: slackState },
  });
  const upgradeHost =
    deps.upgradeHost !== undefined
      ? deps.upgradeHost
      : db && config.autoUpgrade !== false && isGlobalInstall(PACKAGE_DIR)
        ? createUpgradeHost(config, {
            packageDir: PACKAGE_DIR,
            backupState: (from) => backupStateDb(db, join(config.configDir, "backups"), from),
          })
        : null;
  const core = (deps.createRelay ?? createRelay)({
    adapter,
    config,
    deps: {
      db,
      workerFactoryForKind: (kind: string) => createWorkerFactory({ kind }),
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
