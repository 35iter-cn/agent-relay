import { extractMedia } from "./infra/fs/media.ts";
import { expandAttachments } from "./infra/fs/attachments.ts";
import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendDailyJsonl, createLog } from "./infra/logging/log.ts";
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
  STALL_CHECK_MS,
  STALL_SILENCE_MS,
  STALL_TOOL_MS,
  SYNTHETIC_SETTLE_MS,
  SYNTHETIC_TOOL_MAX_MS,
  THREAD_RETENTION_MS,
  WORKER_IDLE_MS,
} from "./application/shared/limits.ts";
import { isoAt } from "./domain/shared/time.ts";
import { ensurePrivateDir, fileMtimeMs } from "./infra/fs/fs.ts";
import { readSessionSignal } from "./adapters/workers/signals.ts";
import { readBootId } from "./infra/process/boot.ts";
import { readProcStartTicks } from "./adapters/shared/proc.ts";
import { openStateDb } from "./infra/sqlite/db.ts";
import { createRepositories } from "./adapters/persistence/repositories.ts";
import { createUnitOfWork } from "./adapters/persistence/unit-of-work.ts";
import { createAddressRepository } from "./adapters/persistence/addresses.ts";
import {
  createConversationPort,
  createHistoryPort,
  createPromptPort,
  createSoulPort,
  createSteerPort,
} from "./adapters/persistence/application-ports.ts";
import { createNoticeTargetPort } from "./adapters/slack/notice-target.ts";
import { createCommandFilePort } from "./infra/fs/command-queue.ts";
import { workerEnvWithShim } from "./adapters/workers/relay-bin.ts";
import { pruneHistory } from "./adapters/persistence/loop-history.ts";
import { pruneOldFiles } from "./infra/fs/retention.ts";
import { pruneStateDb } from "./infra/sqlite/prune.ts";
import { WorkerRuntime } from "./application/workers/worker-runtime.ts";
import { NoticeService } from "./application/services/notice.ts";
import { JobService } from "./application/services/jobs.ts";
import { ThreadService } from "./application/services/threads.ts";
import { LoopService } from "./application/services/loops.ts";
import { SoulService } from "./application/services/souls.ts";
import { loopBotId } from "./domain/loops/model.ts";
import { createPrompts } from "./application/services/prompt-library.ts";
import { createPromptStore } from "./adapters/persistence/prompt-files.ts";
import { SessionRegistry } from "./application/shared/session-registry.ts";
import { createRunHandles } from "./application/shared/runtime.ts";
import { DELIVERY_BACKOFF_MS } from "./application/shared/consts.ts";
import { createCommands } from "./application/commands/command-handle.ts";
import { createDelivery } from "./application/delivery/delivery-deliver.ts";
import { RestartService } from "./application/recovery/restart-handle.ts";
import { createScheduler } from "./application/schedule/schedule-job.ts";
import { createLoopRunner } from "./application/schedule/loop-run.ts";
import { TurnStop } from "./application/turns/turn-stop.ts";
import { TurnRuntime } from "./application/turns/inbound-accept.ts";
import { TurnWatch } from "./application/turns/turn-watch.ts";
import { TurnActivity } from "./application/turns/turn-activity.ts";
import { TurnProgress } from "./application/turns/turn-progress.ts";
import { TurnState } from "./application/turns/turn-state.ts";
import { StallWatch } from "./application/turns/turn-stall-watch.ts";
import { LoopHealth } from "./application/turns/turn-loop-health.ts";
import { createWorkers } from "./application/workers/workers.ts";
import { BootRecovery } from "./application/recovery/boot-recover.ts";
import { StatePrune } from "./application/recovery/state-prune.ts";
import type { PlatformAdapter } from "./application/contracts/messaging.ts";
import type { Log, RelayConfig } from "./application/contracts/config.ts";
import type {
  ConversationRecord,
  JobLike,
  JobRecord,
  RuntimeDeps,
  SpawnFn,
} from "./application/contracts/runtime.ts";
import type { PromptLibrary } from "./application/contracts/prompts.ts";
import type { SqliteDb } from "./storage.ts";
import { errorCode } from "./domain/shared/errors.ts";

export interface CoreDeps extends RuntimeDeps {
  now?: () => number;
  instanceId?: string;
  spawn?: SpawnFn;
  readStartTicks?: (pid: unknown) => string | null;
  readBootId?: () => string | null;
  kill?: (target: number, signal?: NodeJS.Signals) => unknown;
  probeAlive?: (pid: unknown) => boolean;
  log?: Log;
  stallGraceMs?: number;
  exit?: (code: number) => void;
  timings?: Record<string, number>;
  restart?: { waitMs?: number; settleMs?: number };
  deliveryRetryMs?: number;
  deliveryBackoffMs?: number[];
  db?: SqliteDb | null;
  repos?: ReturnType<typeof createRepositories> | null;
  notices?: NoticeService;
  prompts?: PromptLibrary;
  workerIdleMs?: number;
  reloadIdleMs?: number;
  syntheticSettleMs?: number;
  threadRetentionMs?: number;
  loopThrottleMs?: number;
  backlogLimit?: number;
}

export function createCore({
  adapter,
  config,
  deps = {},
}: {
  adapter: PlatformAdapter;
  config: RelayConfig;
  deps?: CoreDeps;
}) {
  const now = deps.now ?? (() => Date.now());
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
  const log = deps.log ?? createLog();
  const stallGraceMs = deps.stallGraceMs ?? 5_000;
  const exitProcess = deps.exit ?? ((code: number) => process.exit(code));
  const timings = {
    stallMs: STALL_SILENCE_MS,
    toolStallMs: STALL_TOOL_MS,
    checkMs: STALL_CHECK_MS,
    firstFrameMs: POOL_FIRST_FRAME_MS,
    syntheticToolMaxMs: SYNTHETIC_TOOL_MAX_MS,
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
  const repos = deps.repos ?? createRepositories(db);
  const { jobs, convs, loops, seen, meta, restart: restartRepo, notices: noticeRepo } = repos;
  const loopHistoryDir = config.loopHistoryDir ?? join(config.configDir, "loops");
  const notices = deps.notices ?? new NoticeService({ store: noticeRepo, adapter, now, log });
  const prompts =
    deps.prompts ??
    createPrompts({
      store: createPromptStore({ dir: config.promptsDir, userDir: config.userPromptsDir, log }),
      dir: config.promptsDir,
      userDir: config.userPromptsDir,
      log,
      cli: config.cli,
      configDir: config.configDir,
    });
  const workerIdleMs = Number.isFinite(deps.workerIdleMs)
    ? Number(deps.workerIdleMs)
    : WORKER_IDLE_MS;
  const reloadIdleMs = Number.isFinite(deps.reloadIdleMs)
    ? Number(deps.reloadIdleMs)
    : CONVERSATION_RELOAD_IDLE_MS;
  const syntheticSettleMs = Number.isFinite(deps.syntheticSettleMs)
    ? Number(deps.syntheticSettleMs)
    : SYNTHETIC_SETTLE_MS;
  const threadRetentionMs = Number.isFinite(deps.threadRetentionMs)
    ? Number(deps.threadRetentionMs)
    : THREAD_RETENTION_MS;
  const loopThrottleMs = Number.isFinite(deps.loopThrottleMs)
    ? Number(deps.loopThrottleMs)
    : LOOP_THROTTLE_MS;
  const logDir = join(config.logDir, adapter.name);
  const commandDir = config.commandDir();
  ensurePrivateDir(logDir);
  ensurePrivateDir(commandDir);

  const isoNow = () => isoAt(now());
  const backlogLimit = Number(deps.backlogLimit ?? 200);

  function appendLog(record: Record<string, unknown>): void {
    appendDailyJsonl(logDir, record, { now });
  }

  function sessionBound(entry: ConversationRecord | null | undefined): boolean {
    return Boolean(entry?.harnessSessionId || entry?.harnessSessionFile);
  }

  function latestJobFor(key: string) {
    return jobs.latestForKey(key);
  }

  function botIdOfJob(job: JobLike | null | undefined): string {
    if (job?.inbound?.botId) return String(job.inbound.botId);
    if (job?.loop?.id) {
      const loop = loops.get(job.loop.id);
      if (loop) return loopBotId(loop);
    }
    const match = String(job?.key ?? "").match(/^slack-\d+-([a-z][a-z0-9-]{0,15})$/);
    return match?.[1] ?? "pi";
  }

  const unitOfWork = createUnitOfWork(db);
  const jobService = new JobService({ isoNow, jobs, unitOfWork });
  const threadService = new ThreadService({ convs, unitOfWork });
  const loopService = new LoopService({ loops, loopsRepo: loops, meta });
  const soulService = new SoulService(createSoulPort(db));
  const addressesPort = createAddressRepository(db);
  const conversationsPort = createConversationPort(db);
  const historyPort = createHistoryPort();
  const promptPort = createPromptPort();
  const steersPort = createSteerPort(db);
  const commandFilePort = createCommandFilePort();
  const noticeTargetPort = createNoticeTargetPort();
  const attachmentsPort = { expandAttachments };
  const mediaPort = { extractMedia };

  const registry = new SessionRegistry(addressesPort);
  const handles = createRunHandles();
  const { workers, idleTimers, sessionDelivery, syntheticBuffers } = registry;
  const slotFor = registry.slotFor.bind(registry);
  const mapGet = registry.mapGet.bind(registry);
  const mapHas = registry.mapHas.bind(registry);
  const mapSet = registry.mapSet.bind(registry);
  const mapDelete = registry.mapDelete.bind(registry);
  const {
    running,
    notes,
    runtimeInbounds,
    children,
    stallTimers,
    sessionJobHandlers,
    progressPromises,
    lastDeliveredText,
  } = handles;

  const restart = new RestartService({
    jobs,
    restartRepo,
    notices,
    log,
    appendLog,
    now,
    isoNow,
    exitProcess,
    restartOpts,
  });

  const turnActivity = new TurnActivity({
    conversations: convs,
    files: { readSignal: readSessionSignal, mtimeMs: fileMtimeMs },
  });
  const turnProgress = new TurnProgress({ adapter, isoNow, jobs, log, progressPromises });
  const turnState = new TurnState({ appendLog, isoNow, jobs, now });
  const stallWatch = new StallWatch({
    activity: turnActivity,
    appendLog,
    botIdOfJob,
    isoNow,
    jobs,
    log,
    notices,
    now,
    timings,
  });
  const loopHealth = new LoopHealth({
    activity: turnActivity,
    appendLog,
    botIdOfJob,
    isoNow,
    jobs,
    log,
    notices,
    now,
    terminate: (...args: Parameters<typeof stop.terminate>) => stop.terminate(...args),
    timings,
  });
  const watch = new TurnWatch({ loop: loopHealth, stall: stallWatch, stallTimers, timings, log });

  const workerRuntime = new WorkerRuntime({
    sessions: repos.workerSessions,
    workerEnv: () => workerEnvWithShim(config.configDir),
  });

  const workersModule: ReturnType<typeof createWorkers> = createWorkers({
    workerRuntime,
    drainInbox: (...args: Parameters<typeof turn.drainInbox>) => turn.drainInbox(...args),
    isAnswerSegment: (...args: Parameters<typeof delivery.isAnswerSegment>) =>
      delivery.isAnswerSegment(...args),
    keyIsBusy: (...args: Parameters<typeof turn.keyIsBusy>) => turn.keyIsBusy(...args),
    probe: (...args: Parameters<typeof turn.probe>) => turn.probe(...args),
    releaseWaiter: (...args: Parameters<typeof turn.releaseWaiter>) => turn.releaseWaiter(...args),
    sendAnswerSegment: (...args: Parameters<typeof delivery.sendAnswerSegment>) =>
      delivery.sendAnswerSegment(...args),
    adapter,
    config,
    deps,
    now,
    spawn,
    log,
    timings,
    db,
    workers,
    idleTimers,
    children,
    sessionDelivery,
    sessionJobHandlers,
    syntheticBuffers,
    lastDeliveredText,
    running,
    mapGet,
    mapSet,
    mapDelete,
    workerIdleMs,
    syntheticSettleMs,
    isoNow,
    appendLog,
    botIdOfJob,
    instanceId,
    jobs,
    convs,
  });

  const stop = new TurnStop({
    addresses: addressesPort,
    clearProgress: turnProgress.clearProgress.bind(turnProgress),
    clearSyntheticBuffer: workersModule.clearSyntheticBuffer,
    clearTurnWaiting: turnState.clearTurnWaiting.bind(turnState),
    drainInbox: (...args: Parameters<typeof turn.drainInbox>) => turn.drainInbox(...args),
    dropQueued: (...args: Parameters<typeof delivery.dropQueued>) => delivery.dropQueued(...args),
    dropReceipts: (...args: Parameters<typeof turn.dropReceipts>) => turn.dropReceipts(...args),
    isScheduled: (...args: Parameters<typeof schedule.isScheduled>) =>
      schedule.isScheduled(...args),
    latestJobFor,
    loopOfRound: (...args: Parameters<typeof schedule.loopOfRound>) =>
      schedule.loopOfRound(...args),
    notRunningText: (...args: Parameters<typeof delivery.notRunningText>) =>
      delivery.notRunningText(...args),
    replyToJob: (...args: Parameters<typeof delivery.replyToJob>) => delivery.replyToJob(...args),
    sendContext: (...args: Parameters<typeof delivery.sendContext>) =>
      delivery.sendContext(...args),
    mapGet,
    mapHas,
    children,
    notes,
    kill,
    probeAlive,
    appendLog,
    log,
    isoNow,
    now,
    notices,
    prompts,
    stallGraceMs,
    botIdOfJob,
    running,
    workers,
    adapter,
    jobs,
    convs,
  });

  const scheduleDeps = {
    conversations: conversationsPort,
    history: historyPort,
    loopsRepo: loops,
    loopService,
    prompts: promptPort,
    selfChain: () => process.env.AGENT_RELAY_SELF_CHAIN,
    acceptJob: (...args: Parameters<typeof turn.acceptJob>) => turn.acceptJob(...args),
    drainInbox: (...args: Parameters<typeof turn.drainInbox>) => turn.drainInbox(...args),
    keyIsBusy: (...args: Parameters<typeof turn.keyIsBusy>) => turn.keyIsBusy(...args),
    steerIntoRunning: (...args: Parameters<typeof turn.steerIntoRunning>) =>
      turn.steerIntoRunning(...args),
    db,
    adapter,
    notices,
    log,
    appendLog,
    isoNow,
    now,
    config,
    running,
    sessionBound,
    botIdOfJob,
    loopHistoryDir,
    loopThrottleMs,
    jobs,
    convs,
    loops,
    seen,
    meta,
    noticeRepo,
  };
  const schedule = { ...createScheduler(scheduleDeps), ...createLoopRunner(scheduleDeps) };

  const delivery = createDelivery({
    loops,
    mediaPort,
    adapter,
    notices,
    log,
    appendLog,
    isoNow,
    now,
    latestJobFor,
    lastDeliveredText,
    deliveryBackoff,
    botIdOfJob,
    clearProgress: turnProgress.clearProgress.bind(turnProgress),
    keyIsBusy: (...args: Parameters<typeof turn.keyIsBusy>) => turn.keyIsBusy(...args),
    jobs,
    convs,
    noticeRepo,
  });

  const turn = new TurnRuntime({
    addresses: addressesPort,
    unitOfWork,
    jobService,
    threadService,
    attachments: attachmentsPort,
    conversations: conversationsPort,
    souls: soulService,
    steers: steersPort,
    acquireWorker: (...args: Parameters<typeof workersModule.acquireWorker>) =>
      workersModule.acquireWorker(...args),
    armStallTimer: watch.armStallTimer.bind(watch),
    clearProgress: turnProgress.clearProgress.bind(turnProgress),
    clearSyntheticBuffer: workersModule.clearSyntheticBuffer,
    clearTurnWaiting: turnState.clearTurnWaiting.bind(turnState),
    deliver: delivery.deliver,
    deliverRound: delivery.deliverRound,
    deliverRoundMessage: delivery.deliverRoundMessage,
    disarmStallTimer: watch.disarmStallTimer.bind(watch),
    finishRound: schedule.finishRound,
    interrupt: stop.interrupt,
    isAnswerSegment: delivery.isAnswerSegment,
    isScheduledLike: schedule.isScheduledLike,
    loopOfRound: schedule.loopOfRound,
    markTurnStarted: turnState.markTurnStarted.bind(turnState),
    markTurnWaiting: turnState.markTurnWaiting.bind(turnState),
    pruneSeen: schedule.pruneSeen,
    rememberDeliveryCtx: workersModule.rememberDeliveryCtx,
    roundTargetOf: schedule.roundTargetOf,
    scheduleIdleClose: workersModule.scheduleIdleClose,
    scheduledBrief: schedule.scheduledBrief,
    scheduledFields: schedule.scheduledFields,
    sendAnswerSegment: delivery.sendAnswerSegment,
    settleRoundDelivery: delivery.settleRoundDelivery,
    startProgress: turnProgress.startProgress.bind(turnProgress),
    adapter,
    config,
    deps,
    now,
    instanceId,
    log,
    timings,
    notices,
    prompts,
    children,
    workers,
    idleTimers,
    notes,
    runtimeInbounds,
    running,
    sessionJobHandlers,
    progressPromises,
    sessionDelivery,
    syntheticBuffers,
    lastDeliveredText,
    mapGet,
    mapHas,
    mapSet,
    mapDelete,
    slotFor,
    workerIdleMs,
    syntheticSettleMs,
    isoNow,
    appendLog,
    botIdOfJob,
    sessionBound,
    readStartTicks,
    reloadIdleMs,
    backlogLimit,
    jobs,
    convs,
    seen,
  });
  const commands: ReturnType<typeof createCommands> = createCommands({
    commandFiles: commandFilePort,
    conversations: conversationsPort,
    noticeTargets: noticeTargetPort,
    prompts: promptPort,
    souls: soulService,
    cancelJob: stop.cancelJob,
    restartJob: stop.restartJob,
    cancelRestart: restart.cancelRestart,
    requestRestart: restart.requestRestart,
    redeliver: delivery.redeliver,
    cancelScheduled: schedule.cancelScheduled,
    scheduleJob: schedule.scheduleJob,
    runLoopRound: schedule.runLoopRound,
    openRoundJob: schedule.openRoundJob,
    loopBusy: schedule.loopBusy,
    purgeLoopEverywhere: schedule.purgeLoopEverywhere,
    adapter,
    config,
    notices,
    log,
    appendLog,
    now,
    exitProcess,
    commandDir,
    isoNow,
    jobs,
    loops,
    convs,
    restartRepo,
  });

  const bootRecovery = new BootRecovery({
    schedule,
    turn,
    stop,
    delivery,
    restart,
    jobs,
    loops,
    meta,
    notices,
    adapter,
    log,
    appendLog,
    now,
    isoNow,
    instanceId,
    readStartTicks,
    probeAlive,
    kill,
    readBootIdImpl,
  });
  const statePrune = new StatePrune({
    now,
    logDir,
    commandDir,
    loopHistoryDir,
    convs,
    adapter,
    log,
    threadRetentionMs,
    prune: {
      pruneOldFiles,
      pruneHistory,
      pruneStateDb: (nowMs, options) => pruneStateDb(db, nowMs, options),
    },
  });
  return {
    repos,
    handle: turn.handle,
    recover: () => bootRecovery.recover(),
    onReady: () => bootRecovery.onReady(),
    cancel: stop.cancel,
    cancelJob: stop.cancelJob,
    restartJob: stop.restartJob,
    checkRestart: restart.checkRestart,
    drainCommands: commands.drainCommands,
    checkStall: (job: JobRecord) => watch.checkStall(job),
    checkLoopHealth: (job: JobRecord) => watch.checkLoopHealth(job),
    scheduleJob: schedule.scheduleJob,
    cancelScheduled: schedule.cancelScheduled,
    startDueJobs: schedule.startDueJobs,
    startDueDeliveries: delivery.startDueDeliveries,
    startDueLoops: schedule.startDueLoops,
    notices,
    prompts,
    redeliver: delivery.redeliver,
    stats: () => ({ running: running.size, pending: jobs.queuedCount() }),
    pruneLogs: () => statePrune.pruneLogs(),
    log,
  };
}
