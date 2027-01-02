import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { asClass, asFunction, asValue, createContainer, InjectionMode } from "awilix";
import { appendDailyJsonl } from "../infra/logging/log.ts";
import {
  AUTO_UPGRADE_CHECK_MS,
  CONVERSATION_RELOAD_IDLE_MS,
  MAX_WORKERS,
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
} from "../shared/limits.ts";
import { readBootId } from "../infra/process/boot.ts";
import { readProcStartTicks } from "../shared/proc.ts";
import { workerEnvWithShim } from "../workers/relay-bin.ts";
import { createWorkerFactory } from "../workers/factory.ts";
import * as promptFiles from "../infra/prompts/files.ts";
import { systemTimers } from "../infra/time/timers.ts";
import { errorCode } from "../shared/errors.ts";
import { DELIVERY_BACKOFF_MS } from "../shared/consts.ts";
import type { SessionStop } from "../shared/messaging.ts";
import { PLATFORM, type RelayConfig } from "../infra/config/types.ts";
import type { CoreOverrides } from "../infra/config/overrides.ts";
import type { SqliteDb } from "../infra/sqlite/types.ts";
import type { SpawnFn, WorkerFactory } from "../workers/types.ts";
import type { UpgradeHost } from "../upgrades/upgrade-types.ts";
import { extractMedia } from "../infra/fs/media.ts";
import { MetaStore } from "../infra/meta.ts";
import { Prompts } from "../turns/prompts.ts";
import type { TurnSettings } from "../turns/settings.ts";
import type { TurnService } from "../turns/service.ts";
import type { LoopService } from "../loops/service.ts";
import type { ScheduleService } from "../schedules/service.ts";
import type { DeliveryService } from "../delivery/service.ts";
import type { NoticeService } from "../notices/service.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { SoulService } from "../souls/service.ts";
import type { RestartService } from "../operations/restart.ts";
import type { Recovery } from "../operations/recovery.ts";
import type { AutoUpgrade } from "../upgrades/auto-upgrade.ts";
import type { PruneFiles } from "../operations/prune.ts";
import type { DrainCommands } from "../operations/usecases/drain-commands.ts";
import { FileCommandQueue } from "../infra/command-queue.ts";
import { registerStorage } from "../infra/sqlite/register.ts";
import { registerSlack } from "../slack/register.ts";
import { registerConversations } from "../conversations/register.ts";
import { registerSouls } from "../souls/register.ts";
import { registerNotices } from "../notices/register.ts";
import { registerDelivery } from "../delivery/register.ts";
import { registerTurns } from "../turns/register.ts";
import { registerLoops } from "../loops/register.ts";
import { registerSchedules } from "../schedules/register.ts";
import { registerOperations } from "../operations/register.ts";
import { registerUpgrades } from "../upgrades/register.ts";
import type { RunSlackSocket } from "../slack/usecases/run-slack-socket.ts";
import type { SlackEventHandlers } from "../slack/usecases/accept-slack-event.ts";

export interface CoreDeps {
  overrides?: CoreOverrides;
}

export interface TestSlackOverrides {
  workspace?: unknown;
  composeReply?: unknown;
  deliverReply?: unknown;
  editMessage?: unknown;
  locateReply?: unknown;
  uploadMedia?: unknown;
  sendNotice?: unknown;
  downloads?: unknown;
  pruneUploads?: unknown;
  startStatus?: unknown;
  finishStatus?: unknown;
  acceptEvent?: unknown;
  runSocket?: unknown;
}

export interface TestCoreDeps extends CoreDeps {
  slack?: TestSlackOverrides;
  db?: SqliteDb;
  upgradeHost?: UpgradeHost | null;
  workerFactoryForKind?: (kind: string) => WorkerFactory;
  backlogLimit?: number;
  deliveryRetryMs?: number;
}

function numberOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function createRelay({
  config,
  deps = {},
}: {
  config: RelayConfig;
  deps?: CoreDeps | TestCoreDeps;
}) {
  const test = deps as TestCoreDeps;
  const overrides = deps.overrides ?? {};
  const timers = systemTimers();
  const instanceId = randomUUID();
  const spawn = spawnProcess;
  const readStartTicks = readProcStartTicks;
  const bootId = readBootId;
  const kill = (target: number, signal?: NodeJS.Signals) => process.kill(target, signal);
  const probeAlive = (pid: unknown) => {
    if (!pid) return false;
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch (error) {
      return errorCode(error) === "EPERM";
    }
  };
  const exitProcess = (code: number) => process.exit(code);
  const timings = {
    stallMs: STALL_SILENCE_MS,
    toolStallMs: STALL_TOOL_MS,
    firstFrameMs: POOL_FIRST_FRAME_MS,
    syntheticToolMaxMs: SYNTHETIC_TOOL_MAX_MS,
    loopNoticeMs: LOOP_NOTICE_MS,
    loopRenoticeMs: LOOP_RENOTICE_MS,
    loopNoticeMax: LOOP_NOTICE_MAX,
    loopParkMs: LOOP_PARK_MS,
    ...(overrides.timings ?? {}),
  };
  const restartOpts = {
    waitMs: RESTART_WAIT_MS,
    settleMs: RESTART_SETTLE_MS,
    ...(overrides.restart ?? {}),
  };
  const deliveryRetryMs = Number(test.deliveryRetryMs ?? overrides.deliveryRetryMs);
  const deliveryBackoff = Number.isFinite(deliveryRetryMs)
    ? DELIVERY_BACKOFF_MS.map(() => deliveryRetryMs)
    : DELIVERY_BACKOFF_MS;
  const reloadIdleMs = numberOr(overrides.reloadIdleMs, CONVERSATION_RELOAD_IDLE_MS);
  const workerIdleMs = numberOr(overrides.workerIdleMs, WORKER_IDLE_MS);
  const syntheticSettleMs = numberOr(overrides.syntheticSettleMs, 10 * 60_000);
  const loopThrottleMs = numberOr(overrides.loopThrottleMs, LOOP_THROTTLE_MS);
  const workerFactoryForKind =
    test.workerFactoryForKind ?? ((kind: string) => createWorkerFactory({ kind }));
  const commandDir = config.commandDir();

  const container = createContainer({
    injectionMode: InjectionMode.CLASSIC,
    strict: true,
  });

  registerStorage(container, test.db);

  container.register({
    config: asValue(config),
    slackFormat: asValue(config.slackFormat ?? "rich_text"),
    timers: asValue(timers),
    instanceId: asValue(instanceId),
    spawn: asValue(spawn as SpawnFn),
    readStartTicks: asValue(readStartTicks),
    bootId: asValue(bootId),
    kill: asValue(kill),
    probeAlive: asValue(probeAlive),
    exitProcess: asValue(exitProcess),
    commandDir: asValue(commandDir),
    workerEnv: asValue(() => workerEnvWithShim(config.configDir)),
    workerFactoryForKind: asValue(workerFactoryForKind),
    extractMedia: asValue(extractMedia),
    promptFiles: asValue(promptFiles),
    commandQueue: asClass(FileCommandQueue).singleton(),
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
    bootNotice: asValue(true),
    logDir: asValue(join(config.logDir, PLATFORM)),
    appendLog: asFunction(
      ({ logDir }: { logDir: string }) =>
        (record: Record<string, unknown>) =>
          appendDailyJsonl(logDir, record),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
    turnSettings: asValue({
      cwd: config.cwd,
      maxWorkers: MAX_WORKERS,
      backlogLimit: test.backlogLimit ?? 200,
      workerIdleMs,
      reloadIdleMs,
      syntheticSettleMs,
      syntheticToolMaxMs: timings.syntheticToolMaxMs ?? SYNTHETIC_TOOL_MAX_MS,
      stallMs: timings.stallMs ?? STALL_SILENCE_MS,
      toolStallMs: timings.toolStallMs ?? STALL_TOOL_MS,
      firstFrameMs: timings.firstFrameMs ?? POOL_FIRST_FRAME_MS,
      loopNoticeMs: timings.loopNoticeMs ?? LOOP_NOTICE_MS,
      loopRenoticeMs: timings.loopRenoticeMs ?? LOOP_RENOTICE_MS,
      loopParkMs: timings.loopParkMs ?? LOOP_PARK_MS,
      loopNoticeMax: timings.loopNoticeMax ?? LOOP_NOTICE_MAX,
    } satisfies TurnSettings),
    deliveryBackoff: asValue(deliveryBackoff),
    loopThrottleMs: asValue(loopThrottleMs),
    waitMs: asValue(restartOpts.waitMs),
    settleMs: asValue(restartOpts.settleMs),
    checkMs: asValue(AUTO_UPGRADE_CHECK_MS),
  });

  registerSlack(container);
  if (test.slack) {
    const tokens: Record<keyof TestSlackOverrides, string> = {
      workspace: "slackWorkspace",
      composeReply: "composeSlackReply",
      deliverReply: "deliverSlackReply",
      editMessage: "editSlackMessage",
      locateReply: "locateSlackReply",
      uploadMedia: "uploadSlackMedia",
      sendNotice: "sendSlackNotice",
      downloads: "downloadSlackAttachments",
      pruneUploads: "pruneSlackUploads",
      startStatus: "startTurnStatus",
      finishStatus: "finishTurnStatus",
      acceptEvent: "acceptSlackEvent",
      runSocket: "runSlackSocket",
    };
    for (const [key, token] of Object.entries(tokens) as Array<
      [keyof TestSlackOverrides, string]
    >) {
      const value = test.slack[key];
      if (value !== undefined) container.register({ [token]: asValue(value) });
    }
  }

  registerConversations(container);
  registerSouls(container);
  registerNotices(container);
  registerDelivery(container);
  registerTurns(container);
  registerLoops(container);
  registerSchedules(container);
  registerOperations(container);
  registerUpgrades(container, test.upgradeHost);

  const runSlackSocket = container.resolve<RunSlackSocket>("runSlackSocket");
  const turns = container.resolve<TurnService>("turns");
  const loops = container.resolve<LoopService>("loops");
  const schedules = container.resolve<ScheduleService>("schedules");
  const delivery = container.resolve<DeliveryService>("delivery");
  const notices = container.resolve<NoticeService>("notices");
  const conversations = container.resolve<ConversationService>("conversations");
  const souls = container.resolve<SoulService>("souls");
  const restart = container.resolve<RestartService>("restart");
  const recovery = container.resolve<Recovery>("recovery");
  const drainCommands = container.resolve<DrainCommands>("drainCommands");
  const pruneFiles = container.resolve<PruneFiles>("pruneFiles");
  const autoUpgrade = container.resolve<AutoUpgrade>("autoUpgrade");

  return {
    startSlack: (handlers: SlackEventHandlers) => runSlackSocket.execute(handlers),
    handle: (inbound: Parameters<TurnService["acceptInbound"]>[0]) => turns.acceptInbound(inbound),
    stopSession: (stop: SessionStop) => turns.stopSession(stop),
    recover: () => recovery.recover(),
    onReady: () => recovery.onReady(),
    drainCommands: () => drainCommands.execute(),
    checkRestart: () => restart.checkRestart(),
    startDueJobs: () => schedules.startDue(),
    startDueDeliveries: () => turns.tick(),
    startDueLoops: () => loops.startDue(),
    checkUpgrade: async () => autoUpgrade.tick(),
    pruneLogs: () => pruneFiles.execute(),
    tick: async () => {
      await drainCommands.execute();
      await restart.checkRestart();
      await schedules.startDue();
      await turns.tick();
      await loops.startDue();
      await autoUpgrade.tick();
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
    },
  };
}
