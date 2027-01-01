import { extractMedia } from "./infra/fs/media.ts";
import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { asClass, asFunction, asValue, createContainer, InjectionMode } from "awilix";
import { appendDailyJsonl } from "./infra/logging/log.ts";
import { setLog, type Log } from "./shared/log.ts";
import {
  AUTO_UPGRADE_CHECK_MS,
  CONVERSATION_RELOAD_IDLE_MS,
  LOOP_NOTICE_MAX,
  LOOP_NOTICE_MS,
  LOOP_PARK_MS,
  LOOP_RENOTICE_MS,
  LOOP_THROTTLE_MS,
  POOL_FIRST_FRAME_MS,
  RESTART_SETTLE_MS,
  RESTART_WAIT_MS,
  STALL_SILENCE_MS,
  STALL_TOOL_MS,
  SYNTHETIC_TOOL_MAX_MS,
  WORKER_IDLE_MS,
} from "./shared/limits.ts";
import { ensurePrivateDir } from "./infra/fs/fs.ts";
import { readBootId } from "./infra/process/boot.ts";
import { readProcStartTicks } from "./shared/proc.ts";
import { openStateDb } from "./infra/sqlite/db.ts";
import { workerEnvWithShim } from "./workers/relay-bin.ts";
import { createWorkerFactory } from "./workers/factory.ts";
import * as promptFiles from "./infra/prompts/files.ts";
import { systemTimers } from "./infra/time/timers.ts";
import { errorCode } from "./shared/errors.ts";
import { DELIVERY_BACKOFF_MS } from "./shared/consts.ts";
import type { ChatPlatform, SessionStop } from "./shared/messaging.ts";
import type { RelayConfig } from "./infra/config/types.ts";
import type { SqliteDb } from "./storage.ts";
import type { SpawnFn, WorkerFactory } from "./workers/types.ts";
import type { UpgradeHost } from "./operations/upgrade-types.ts";
import { MetaStore } from "./infra/meta.ts";
import { createCommandFiles } from "./operations/command-files.ts";
import { Prompts } from "./turns/prompts.ts";
import type { TurnSettings } from "./turns/settings.ts";
import type { TurnService } from "./turns/service.ts";
import type { LoopService } from "./loops/service.ts";
import type { ScheduleService } from "./schedules/service.ts";
import type { DeliveryService } from "./delivery/service.ts";
import type { NoticeService } from "./notices/service.ts";
import type { ConversationService } from "./conversations/service.ts";
import type { SoulService } from "./souls/service.ts";
import type { RestartService } from "./operations/restart.ts";
import type { Recovery } from "./operations/recovery.ts";
import type { CommandService } from "./operations/commands.ts";
import type { AutoUpgrade } from "./operations/auto-upgrade.ts";
import type { PruneFiles } from "./operations/prune.ts";
import { registerConversations } from "./conversations/register.ts";
import { registerSouls } from "./souls/register.ts";
import { registerNotices } from "./notices/register.ts";
import { registerDelivery } from "./delivery/register.ts";
import { registerTurns } from "./turns/register.ts";
import { registerLoops } from "./loops/register.ts";
import { registerSchedules } from "./schedules/register.ts";
import { registerOperations } from "./operations/register.ts";

export interface CoreDeps {
  now?: () => number;
  instanceId?: string;
  spawn?: SpawnFn;
  readStartTicks?: (pid: unknown) => string | null;
  readBootId?: () => string | null;
  kill?: (target: number, signal?: NodeJS.Signals) => unknown;
  probeAlive?: (pid: unknown) => boolean;
  log?: Log;
  exit?: (code: number) => void;
  timings?: Record<string, number>;
  restart?: { waitMs?: number; settleMs?: number };
  deliveryRetryMs?: number;
  deliveryBackoffMs?: number[];
  db?: SqliteDb | null;
  workerFactoryForKind?: (kind: string) => WorkerFactory;
  workerIdleMs?: number;
  reloadIdleMs?: number;
  syntheticSettleMs?: number;
  loopThrottleMs?: number;
  backlogLimit?: number;
  upgradeHost?: UpgradeHost | null;
}

export function createRelay({
  adapter,
  config,
  deps = {},
}: {
  adapter: ChatPlatform;
  config: RelayConfig;
  deps?: CoreDeps;
}) {
  const now = deps.now ?? (() => Date.now());
  const timers = systemTimers();
  const instanceId = deps.instanceId ?? randomUUID();
  const spawn = deps.spawn ?? spawnProcess;
  const readStartTicks = deps.readStartTicks ?? readProcStartTicks;
  const readBootIdImpl = deps.readBootId ?? readBootId;
  const kill =
    deps.kill ?? ((target: number, signal?: NodeJS.Signals) => process.kill(target, signal));
  const probeAlive =
    deps.probeAlive ??
    ((pid: unknown) => {
      if (!pid) return false;
      try {
        process.kill(Number(pid), 0);
        return true;
      } catch (error) {
        return errorCode(error) === "EPERM";
      }
    });
  if (deps.log) setLog(deps.log);
  const exitProcess = deps.exit ?? ((code: number) => process.exit(code));
  const timings = {
    stallMs: STALL_SILENCE_MS,
    syntheticToolMaxMs: SYNTHETIC_TOOL_MAX_MS,
    toolStallMs: STALL_TOOL_MS,
    firstFrameMs: POOL_FIRST_FRAME_MS,
    loopNoticeMs: LOOP_NOTICE_MS,
    loopRenoticeMs: LOOP_RENOTICE_MS,
    loopNoticeMax: LOOP_NOTICE_MAX,
    loopParkMs: LOOP_PARK_MS,
    ...(deps.timings ?? {}),
  };
  const restartOpts = {
    waitMs: RESTART_WAIT_MS,
    settleMs: RESTART_SETTLE_MS,
    ...(deps.restart ?? {}),
  };
  const deliveryRetryMs = Number(deps.deliveryRetryMs);
  const deliveryBackoff = Number.isFinite(deliveryRetryMs)
    ? DELIVERY_BACKOFF_MS.map(() => deliveryRetryMs)
    : Array.isArray(deps.deliveryBackoffMs)
      ? deps.deliveryBackoffMs
      : DELIVERY_BACKOFF_MS;
  const stateDbFile = deps.db
    ? null
    : typeof config.stateDb === "function"
      ? config.stateDb()
      : (config.stateDb ?? null);
  const db = deps.db ?? openStateDb(stateDbFile ?? join(config.configDir, "relay-slack.db"));
  const logDir = join(config.logDir, adapter.name);
  const commandDir = config.commandDir();
  ensurePrivateDir(logDir);
  ensurePrivateDir(commandDir);
  const appendLog = (record: Record<string, unknown>) => appendDailyJsonl(logDir, record, { now });
  const reloadIdleMs = Number.isFinite(deps.reloadIdleMs)
    ? Number(deps.reloadIdleMs)
    : CONVERSATION_RELOAD_IDLE_MS;
  const workerIdleMs = Number.isFinite(deps.workerIdleMs)
    ? Number(deps.workerIdleMs)
    : WORKER_IDLE_MS;
  const syntheticSettleMs = Number.isFinite(deps.syntheticSettleMs)
    ? Number(deps.syntheticSettleMs)
    : 10 * 60_000;
  const loopThrottleMs = Number.isFinite(deps.loopThrottleMs)
    ? Number(deps.loopThrottleMs)
    : LOOP_THROTTLE_MS;
  const workerFactoryForKind =
    deps.workerFactoryForKind ?? ((kind: string) => createWorkerFactory({ kind }));
  const turnSettings: TurnSettings = {
    cwd: config.cwd,
    maxWorkers: adapter.maxWorkers,
    backlogLimit: deps.backlogLimit ?? 200,
    workerIdleMs,
    reloadIdleMs,
    syntheticSettleMs,
    syntheticToolMaxMs: timings.syntheticToolMaxMs ?? SYNTHETIC_TOOL_MAX_MS,
    stallMs: timings.stallMs,
    toolStallMs: timings.toolStallMs,
    firstFrameMs: timings.firstFrameMs,
    loopNoticeMs: timings.loopNoticeMs,
    loopRenoticeMs: timings.loopRenoticeMs,
    loopParkMs: timings.loopParkMs,
    loopNoticeMax: timings.loopNoticeMax,
    deliveryRetryMs,
    deliveryBackoffMs: deliveryBackoff,
  };

  const container = createContainer({
    injectionMode: InjectionMode.CLASSIC,
    strict: true,
  });

  container.register({
    config: asValue(config),
    db: asValue(db),
    now: asValue(now),
    timers: asValue(timers),
    instanceId: asValue(instanceId),
    platform: asValue(adapter),
    spawn: asValue(spawn),
    readStartTicks: asValue(readStartTicks),
    readBootId: asValue(readBootIdImpl),
    kill: asValue((pid: number, signal?: string) =>
      kill(pid, signal as NodeJS.Signals | undefined),
    ),
    probeAlive: asValue(probeAlive),
    exitProcess: asValue(exitProcess),
    appendLog: asValue(appendLog),
    logDir: asValue(logDir),
    commandDir: asValue(commandDir),
    workerEnv: asValue(() => workerEnvWithShim(config.configDir)),
    workerFactoryForKind: asValue(workerFactoryForKind),
    upgradeHost: asValue(deps.upgradeHost ?? null),
    extractMedia: asValue(extractMedia),
    promptFiles: asValue(promptFiles),
    commandFiles: asValue(createCommandFiles()),
    promptStore: asFunction(
      ({
        promptFiles: files,
        config: relayConfig,
      }: {
        promptFiles: typeof promptFiles;
        config: RelayConfig;
      }) =>
        files.createPromptStore({
          dir: relayConfig.promptsDir,
          userDir: relayConfig.userPromptsDir,
        }),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
    promptDir: asValue(config.promptsDir),
    cli: asValue(config.cli),
    prompts: asClass(Prompts).singleton(),
    metaStore: asClass(MetaStore).singleton(),
    configDir: asValue(config.configDir),
    userPromptsDir: asValue(config.userPromptsDir),
    turnSettings: asValue(turnSettings),
    deliveryBackoff: asValue(deliveryBackoff),
    loopThrottleMs: asValue(loopThrottleMs),
    waitMs: asValue(restartOpts.waitMs),
    settleMs: asValue(restartOpts.settleMs),
    checkMs: asValue(AUTO_UPGRADE_CHECK_MS),
    bootId: asValue(readBootIdImpl),
    bootNotice: asValue(adapter.bootNotice !== false),
  });

  registerConversations(container);
  registerSouls(container);
  registerNotices(container);
  registerDelivery(container);
  registerTurns(container);
  registerLoops(container);
  registerSchedules(container);
  registerOperations(container);

  const turns = container.resolve<TurnService>("turns");
  const loops = container.resolve<LoopService>("loops");
  const schedules = container.resolve<ScheduleService>("schedules");
  const delivery = container.resolve<DeliveryService>("delivery");
  const notices = container.resolve<NoticeService>("notices");
  const conversations = container.resolve<ConversationService>("conversations");
  const souls = container.resolve<SoulService>("souls");
  const restart = container.resolve<RestartService>("restart");
  const recovery = container.resolve<Recovery>("recovery");
  const commands = container.resolve<CommandService>("commands");
  const pruneFiles = container.resolve<PruneFiles>("pruneFiles");
  const autoUpgrade = deps.upgradeHost ? container.resolve<AutoUpgrade>("autoUpgrade") : null;

  return {
    handle: (inbound: Parameters<TurnService["acceptInbound"]>[0]) => turns.acceptInbound(inbound),
    stopSession: (stop: SessionStop) => turns.stopSession(stop),
    recover: () => recovery.recover(),
    onReady: () => recovery.onReady(),
    drainCommands: () => commands.drain(),
    checkRestart: () => restart.checkRestart(),
    startDueJobs: () => schedules.startDue(now()),
    startDueDeliveries: () => turns.tick(now()),
    startDueLoops: () => loops.startDue(now()),
    checkUpgrade: async () => autoUpgrade?.tick() ?? "skipped",
    pruneLogs: () => pruneFiles.execute(),
    tick: async () => {
      await commands.drain();
      await restart.checkRestart();
      await schedules.startDue(now());
      await turns.tick(now());
      await loops.startDue(now());
      if (autoUpgrade) await autoUpgrade.tick();
    },
    shutdown: () => turns.shutdown(),
    services: {
      turns,
      loops,
      schedules,
      delivery,
      notices,
      conversations,
      souls,
      restart,
      recovery,
      commands,
    },
  };
}
