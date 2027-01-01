import { extractMedia } from "./infra/fs/media.ts";
import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendDailyJsonl } from "./infra/logging/log.ts";
import { log, setLog, type Log } from "./shared/log.ts";
import {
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
import {
  createPromptStore,
  canonicalPromptPath,
  loopDir,
  resolveLoopPrompt,
} from "./infra/prompts/files.ts";
import { pruneOldFiles } from "./infra/fs/retention.ts";
import { systemTimers } from "./infra/time/timers.ts";
import { errorCode, errorMessage } from "./shared/errors.ts";
import { DELIVERY_BACKOFF_MS } from "./shared/consts.ts";
import type { ChatPlatform, SessionStop } from "./shared/messaging.ts";
import type { RelayConfig } from "./infra/config/types.ts";
import type { SqliteDb } from "./storage.ts";
import type { SpawnFn, WorkerFactory } from "./workers/types.ts";
import type { UpgradeHost } from "./operations/upgrade-types.ts";
import { MetaStore } from "./infra/meta.ts";
import { ConversationService } from "./conversations/service.ts";
import { SoulStore } from "./souls/store.ts";
import { SoulService } from "./souls/service.ts";
import { NoticeStore } from "./notices/store.ts";
import { NoticeService } from "./notices/service.ts";
import { DeliveryStore } from "./delivery/store.ts";
import { DeliveryService } from "./delivery/service.ts";
import { Prompts } from "./turns/prompts.ts";
import { TurnStore } from "./turns/store.ts";
import { TurnService, type TurnLoopInfo } from "./turns/service.ts";
import { LoopStore } from "./loops/store.ts";
import { LoopService, type LoopPrompts } from "./loops/service.ts";
import { ScheduleStore } from "./schedules/store.ts";
import { ScheduleService } from "./schedules/service.ts";
import { RestartStore, RestartService } from "./operations/restart.ts";
import { AutoUpgrade } from "./operations/auto-upgrade.ts";
import { Recovery } from "./operations/recovery.ts";
import { CommandService } from "./operations/commands.ts";
import { createCommandFiles } from "./operations/command-files.ts";
import { isFinished } from "./turns/model.ts";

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

export function createCore({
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

  const meta = new MetaStore(db);
  const conversations = new ConversationService(db, now);
  const souls = new SoulStore(db);
  const soulService = new SoulService(souls, now);
  const noticeStore = new NoticeStore(db);
  const notices = new NoticeService(noticeStore, adapter, now);
  const deliveryStore = new DeliveryStore(db);
  const delivery = new DeliveryService({
    store: deliveryStore,
    platform: adapter,
    notices,
    extractMedia,
    now,
    timers,
    backoff: deliveryBackoff,
  });
  const prompts = new Prompts({
    store: createPromptStore({ dir: config.promptsDir, userDir: config.userPromptsDir }),
    dir: config.promptsDir,
    userDir: config.userPromptsDir,
    cli: config.cli,
    configDir: config.configDir,
  });
  const turnsStore = new TurnStore(db);
  const loopStore = new LoopStore(db);
  const scheduleStore = new ScheduleStore(db);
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

  const loopPrompts: LoopPrompts = {
    canonicalPromptPath,
    loopDir,
    resolveLoopPrompt,
    validateLoopPrompt(input) {
      const id = String(input?.id ?? "");
      const configDir = String(input?.configDir ?? config.configDir);
      const file = canonicalPromptPath(configDir, id);
      return resolveLoopPrompt(file).error ?? null;
    },
  };

  const turnsAdapter = {
    create: (request: Parameters<TurnService["create"]>[0]) => turns.create(request),
    save: (turn: Parameters<TurnService["save"]>[0]) => turns.save(turn),
    steerWake: (request: Parameters<TurnService["steerWake"]>[0]) => turns.steerWake(request),
    activeForConversation: (id: number) => turns.activeForConversation(id),
    activeForLoop: (loopId: string) => turns.activeForLoop(loopId),
    activeForRound: (roundId: number) => turns.activeForRound(roundId),
    latestForRound: (roundId: number) => turns.latestForRound(roundId),
    requestDrain: () => turns.requestDrain(),
  };
  const loops: LoopService = new LoopService({
    store: loopStore,
    turns: turnsAdapter,
    prompts: loopPrompts,
    notices,
    meta,
    configDir: config.configDir,
    now,
    requestDrain: () => turns.requestDrain(),
    appendLog,
    botExists: (botId) => {
      const bots = adapter.bots;
      return !bots || !Object.keys(bots).length ? true : Boolean(bots[botId]);
    },
    maxWorkers: () => adapter.maxWorkers,
    runningCount: () => turnsStore.runningCount(),
    throttleMs: loopThrottleMs,
  });
  const schedules = new ScheduleService({
    store: scheduleStore,
    contexts: {
      conversation: (id) => {
        const conversation = conversations.byId(id);
        if (!conversation) return null;
        return {
          channel: conversation.state.channel,
          threadTs: conversation.state.threadTs,
          rootText: conversation.state.rootText,
          rootMessageId: conversation.state.rootMessageId,
          botId: conversation.botId,
        };
      },
      round: (id) => loops.roundTarget(id),
    },
    turns: {
      create: (request) => turns.create(request),
      steerWake: (request) => turns.steerWake(request),
      activeForConversation: (id) => turns.activeForConversation(id),
      activeForRound: (id) => turns.activeForRound(id),
    },
    prompts: {
      writeJobPromptFile: (userPromptsDir, name, prompt) =>
        promptFiles.writeJobPromptFile(userPromptsDir, name, prompt),
      jobPromptPath: (userPromptsDir, name) => promptFiles.jobPromptPath(userPromptsDir, name),
      promptFileExists: (file) => promptFiles.promptFileExists(file),
    },
    userPromptsDir: config.userPromptsDir,
    notices,
    now,
    requestDrain: () => turns.requestDrain(),
    appendLog,
  });
  const workerFactoryForKind =
    deps.workerFactoryForKind ?? ((kind: string) => createWorkerFactory({ kind }));
  const turns: TurnService = new TurnService({
    store: turnsStore,
    conversations,
    souls,
    delivery,
    notices,
    prompts,
    platform: adapter,
    workerFactoryForKind,
    instanceId,
    now,
    timers,
    spawn,
    workerEnv: () => workerEnvWithShim(config.configDir),
    cwd: config.cwd,
    maxWorkers: adapter.maxWorkers,
    appendLog,
    requestDrain: () => turns.requestDrain(),
    backlogLimit: deps.backlogLimit,
    loopInfo: (turn): TurnLoopInfo | null => {
      const state = turn.state;
      if (!state.loopId) return null;
      const loop = loopStore.get(state.loopId);
      const round = state.loopRoundId != null ? loopStore.roundById(state.loopRoundId) : null;
      if (!loop || !round) return null;
      const promptFile = canonicalPromptPath(config.configDir, loop.id);
      const source = resolveLoopPrompt(promptFile);
      return {
        id: loop.id,
        title: loop.title,
        round: round.round,
        prompt: source.text ?? state.promptText,
        promptFile,
        last: round.lastLine ?? "",
        trigger: round.trigger ?? "resume",
        lateMs: round.lateMs ?? 0,
        botId: loop.botId ?? "pi",
      };
    },
    roundTarget: (id) => loops.roundTarget(id),
    onRoundSettled: (turn, result) => loops.settleRound(turn, result),
    readStartTicks,
    probeAlive,
    kill: (pid, signal) => kill(pid, signal as NodeJS.Signals | undefined),
    limits: {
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
    },
  });

  const restartStore = new RestartStore(db);
  const restart = new RestartService({
    store: restartStore,
    notices,
    timers,
    now,
    exitProcess,
    appendLog,
    busyCounts: () => {
      const counts = turns.busyCounts();
      const settleMs = restartOpts.settleMs;
      const fresh = turnsStore
        .list()
        .filter((turn) => isFinished(turn.state) && now() - turn.state.updatedAt < settleMs).length;
      return { ...counts, fresh };
    },
    finishedSince: (requestedAt) =>
      turnsStore
        .list()
        .filter((turn) => isFinished(turn.state) && turn.state.updatedAt >= requestedAt).length,
    waitMs: restartOpts.waitMs,
    settleMs: restartOpts.settleMs,
  });

  const recovery = new Recovery({
    turns,
    loops,
    restart,
    notices,
    meta,
    now,
    appendLog,
    bootId: readBootIdImpl,
    bootNotice: adapter.bootNotice !== false,
  });

  const commandFiles = createCommandFiles();
  const commands = new CommandService({
    files: commandFiles,
    dir: commandDir,
    platform: adapter,
    notices,
    conversations,
    souls: soulService,
    schedules,
    loops,
    turns,
    restart,
    now,
    exitProcess,
    appendLog,
  });

  const autoUpgrade = deps.upgradeHost
    ? new AutoUpgrade({
        host: deps.upgradeHost,
        restart,
        restartRepo: restartStore,
        now,
        appendLog,
      })
    : null;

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
    pruneLogs: () => {
      const removed = pruneOldFiles(logDir, 72 * 3_600_000, now());
      pruneOldFiles(commandDir, 10 * 60_000, now());
      try {
        const pruned = adapter.prune();
        if (pruned && typeof (pruned as Promise<unknown>).catch === "function")
          (pruned as Promise<unknown>).catch((error) => log("warn", "prune", errorMessage(error)));
      } catch (error) {
        log("warn", "prune", errorMessage(error));
      }
      return removed;
    },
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
