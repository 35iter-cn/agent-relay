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
import { BusySupport } from "./application/services/busy.ts";
import { ScheduleSupport } from "./application/schedule/schedule-support.ts";
import { LoopRoundTracker } from "./application/schedule/loop-tracker.ts";
import { ThreadService } from "./application/services/threads.ts";
import { LoopService } from "./application/services/loops.ts";
import { SoulService } from "./application/services/souls.ts";
import { loopBotId } from "./domain/loops/model.ts";
import { PromptLibraryService } from "./application/services/prompt-library.ts";
import { createPromptStore } from "./adapters/persistence/prompt-files.ts";
import { SessionRegistry } from "./application/actors/session-registry.ts";
import { ActorSupervisor } from "./application/actors/actor-supervisor.ts";
import { ActorEffects } from "./application/actors/actor-effects.ts";
import { turnEffects } from "./application/actors/turn-effects.ts";
import type { TurnEffectPorts } from "./application/actors/turn-effects.ts";
import { ConversationActor } from "./application/actors/conversation-actor.ts";
import { DELIVERY_BACKOFF_MS, SYSTEM_GROUP } from "./application/shared/consts.ts";
import { identifierLine, roundStartedAt } from "./application/shared/job-labels.ts";
import { isConversationCategory, isFinished, kindOf } from "./domain/jobs/model.ts";
import type { TurnEvent } from "./domain/jobs/turn-machine.ts";
import { messageText } from "./domain/replies.ts";
import { errorCode, errorMessage } from "./domain/shared/errors.ts";
import { CommandService } from "./application/commands/command-handle.ts";
import { DeliveryRuntime } from "./application/delivery/delivery-deliver.ts";
import { RestartService } from "./application/recovery/restart-handle.ts";
import { LoopRunner } from "./application/schedule/loop-run.ts";
import { ScheduleRuntime } from "./application/schedule/schedule-job.ts";
import { makeTurnStop } from "./application/turns/turn-stop.ts";
import { makeTurnRuntime } from "./application/turns/inbound-accept.ts";
import type { TimerHandle } from "./application/contracts/clock.ts";
import { TurnActivity } from "./application/turns/turn-activity.ts";
import { TurnProgress } from "./application/turns/turn-progress.ts";
import { TurnState } from "./application/turns/turn-state.ts";
import { StallWatch } from "./application/turns/turn-stall-watch.ts";
import { LoopHealth } from "./application/turns/turn-loop-health.ts";
import { WorkersRuntime } from "./application/workers/workers.ts";
import { BootRecovery } from "./application/recovery/boot-recover.ts";
import { StatePrune } from "./application/recovery/state-prune.ts";
import type { PlatformAdapter } from "./application/contracts/messaging.ts";
import type { Log, RelayConfig } from "./application/contracts/config.ts";
import { systemTimers } from "./infra/time/timers.ts";
import type { ConversationRecord } from "./domain/threads/types.ts";
import type {
  JobLike,
  JobRecord,
  RuntimeDeps,
  SpawnFn,
  TurnInbound,
} from "./application/contracts/runtime.ts";
import type { PromptLibrary } from "./application/contracts/prompts.ts";
import type { SqliteDb } from "./storage.ts";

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
    new PromptLibraryService({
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
    timers,
  });

  const turnProgress = new TurnProgress({ adapter, isoNow, jobs, log });
  const turnState = new TurnState({ appendLog, isoNow, jobs, now });
  const busy = new BusySupport({
    adapter,
    addresses: addressesPort,
    convs,
    isoNow,
    jobs,
    log,
    runtime: registry,
  });
  const delivery = new DeliveryRuntime({
    loops,
    mediaPort,
    adapter,
    notices,
    log,
    appendLog,
    isoNow,
    now,
    timers,
    route: (job: JobRecord, event: TurnEvent) => routeEvent(job.key, job.id, event),
    latestJobFor,
    runtime: registry,
    deliveryBackoff,
    botIdOfJob,
    clearProgress: (job) => turnProgress.clearProgress(job),
    keyIsBusy: busy.keyIsBusy,
    jobs,
    convs,
    noticeRepo,
  });
  const workerRuntime = new WorkerRuntime({
    sessions: repos.workerSessions,
    workerEnv: () => workerEnvWithShim(config.configDir),
  });
  let drainHook: (() => void) | null = null;
  const drainInbox = (): void => {
    drainHook?.();
  };
  const workersModule: WorkersRuntime = new WorkersRuntime({
    workerRuntime,
    drainInbox,
    isAnswerSegment: delivery.isAnswerSegment,
    keyIsBusy: busy.keyIsBusy,
    probe: busy.probe,
    releaseWaiter: busy.releaseWaiter,
    sendAnswerSegment: delivery.sendAnswerSegment,
    adapter,
    config,
    deps,
    now,
    timers,
    spawn,
    log,
    timings,
    db,
    runtime: registry,
    workerIdleMs,
    syntheticSettleMs,
    isoNow,
    appendLog,
    botIdOfJob,
    instanceId,
    jobs,
    convs,
  });
  const support = new ScheduleSupport({ prompts: promptPort, seen });
  const tracker = new LoopRoundTracker({
    runtime: registry,
    appendLog,
    config,
    convs,
    history: historyPort,
    isoNow,
    jobs,
    log,
    loopHistoryDir,
    loopService,
    loops,
    notices,
    now,
    prompts: promptPort,
  });
  const stop = makeTurnStop({
    addresses: addressesPort,
    clearProgress: (job) => turnProgress.clearProgress(job),
    clearSyntheticBuffer: workersModule.clearSyntheticBuffer,
    clearTurnWaiting: (job) => turnState.clearTurnWaiting(job),
    dropQueued: delivery.dropQueued,
    dropReceipts: busy.dropReceipts,
    isScheduled: support.isScheduled,
    latestJobFor,
    loopOfRound: tracker.loopOfRound,
    notRunningText: delivery.notRunningText,
    replyToJob: delivery.replyToJob,
    sendContext: delivery.sendContext,
    runtime: registry,
    kill,
    probeAlive,
    timers,
    appendLog,
    log,
    isoNow,
    now,
    notices,
    prompts,
    stallGraceMs,
    botIdOfJob,
    adapter,
    jobs,
    convs,
  });
  const turnActivity = new TurnActivity({
    conversations: convs,
    files: { readSignal: readSessionSignal, mtimeMs: fileMtimeMs },
  });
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
    terminate: stop.terminate,
    timings,
  });
  const stallTimers = new Map<unknown, TimerHandle>();
  const armStallTimer = (job: JobRecord, key: string): void => {
    const timer = timers.setInterval(() => {
      stallWatch
        .checkStall(job)
        .then(() => loopHealth.checkLoopHealth(job))
        .catch((error) => log("warn", "stall", errorMessage(error)));
    }, timings.checkMs);
    timer.unref?.();
    stallTimers.set(key, timer);
  };
  const disarmStallTimer = (key: string): void => {
    const handle = stallTimers.get(key);
    if (handle) timers.clearInterval(handle);
    stallTimers.delete(key);
  };
  const turn = makeTurnRuntime({
    addresses: addressesPort,
    emitResult: (key, jobId, event) => routeEvent(key, jobId, event),
    unitOfWork,
    jobService,
    threadService,
    attachments: attachmentsPort,
    conversations: conversationsPort,
    souls: soulService,
    steers: steersPort,
    acquireWorker: workersModule.acquireWorker,
    armStallTimer,
    clearProgress: (job) => turnProgress.clearProgress(job),
    clearSyntheticBuffer: workersModule.clearSyntheticBuffer,
    clearTurnWaiting: (job) => turnState.clearTurnWaiting(job),
    deliver: delivery.deliver,
    deliverRound: delivery.deliverRound,
    deliverRoundMessage: delivery.deliverRoundMessage,
    disarmStallTimer,
    finishRound: tracker.finishRound,
    interrupt: stop.interrupt,
    isAnswerSegment: delivery.isAnswerSegment,
    isScheduledLike: support.isScheduledLike,
    loopOfRound: tracker.loopOfRound,
    markTurnStarted: (job: JobRecord) => turnState.markTurnStarted(job),
    markTurnWaiting: (job: JobRecord) => turnState.markTurnWaiting(job),
    pruneSeen: support.pruneSeen,
    rememberDeliveryCtx: workersModule.rememberDeliveryCtx,
    roundTargetOf: tracker.roundTargetOf,
    scheduleIdleClose: workersModule.scheduleIdleClose,
    scheduledBrief: support.scheduledBrief,
    scheduledFields: support.scheduledFields,
    sendAnswerSegment: delivery.sendAnswerSegment,
    settleRoundDelivery: delivery.settleRoundDelivery,
    startProgress: (job) => turnProgress.startProgress(job),
    adapter,
    config,
    deps,
    now,
    timers,
    instanceId,
    log,
    timings,
    notices,
    prompts,
    runtime: registry,
    hasProgress: (jobId) => turnProgress.has(jobId),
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
  drainHook = turn.drainInbox;
  const scheduleDeps = {
    conversations: conversationsPort,
    history: historyPort,
    loopsRepo: loops,
    loopService,
    tracker,
    support,
    prompts: promptPort,
    selfChain: () => process.env.AGENT_RELAY_SELF_CHAIN,
    acceptJob: turn.acceptJob,
    keyIsBusy: busy.keyIsBusy,
    steerIntoRunning: turn.steerIntoRunning,
    db,
    adapter,
    notices,
    log,
    appendLog,
    isoNow,
    now,
    config,
    runtime: registry,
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
    route: (job: JobRecord, event: TurnEvent) => routeEvent(job.key, job.id, event),
  };
  const loopRunner = new LoopRunner(scheduleDeps);
  const scheduleRuntime = new ScheduleRuntime(scheduleDeps);

  const commands: CommandService = new CommandService({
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
    cancelScheduled: scheduleRuntime.cancelScheduled,
    scheduleJob: scheduleRuntime.scheduleJob,
    runLoopRound: loopRunner.runLoopRound,
    openRoundJob: loopRunner.openRoundJob,
    loopBusy: loopRunner.loopBusy,
    purgeLoopEverywhere: loopRunner.purgeLoopEverywhere,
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
    schedule: {
      migrateScheduledPrompts: () => scheduleRuntime.migrateScheduledPrompts(),
      loopBusy: (id) => loopRunner.loopBusy(id),
      purgeLoopEverywhere: (id) => loopRunner.purgeLoopEverywhere(id),
    },
    turn,
    route: (job: JobRecord, event: TurnEvent) => routeEvent(job.key, job.id, event),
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
  const settleCleanup = (job: { id: unknown; key: string }): void => {
    disarmStallTimer(job.key);
    registry.dropChild(job.key);
    registry.clearNote(job.id);
    registry.clearInbound(job.id);
  };
  const routeEvent = (key: string, jobId: unknown, event: TurnEvent) =>
    supervisors.sendForJob(String(jobId), key, event);
  const effectPorts: TurnEffectPorts = {
    spawnWorker: async (job) => {
      const record = jobs.get(String(job.id));
      if (record && !isFinished(record)) turn.startJob(record);
    },
    promptWorker: async () => {
      throw new Error("effect-not-routed:prompt-worker");
    },
    steerWorker: async () => {
      throw new Error("effect-not-routed:steer-worker");
    },
    deliverSegment: async () => {
      throw new Error("effect-not-routed:deliver-segment");
    },
    deliverParts: async (job, delivered) => {
      const record = jobs.get(String(job.id));
      if (!record) return;
      settleCleanup(record);
      appendLog({
        event: "done",
        job: record.id,
        key: record.key,
        session: record.session,
        code: record.code ?? null,
        elapsedMs: now() - roundStartedAt(record),
      });
      if (tracker.roundTargetOf(record))
        await delivery.settleRoundDelivery(record, delivered ?? false);
      else if (isConversationCategory(record)) {
        const outcome = await delivery.deliver(record);
        if (!outcome.failed) return { type: "delivery-settled" };
        return { type: "delivery-failed", retryable: outcome.retryable };
      } else await delivery.deliverRound(record);
      await busy.dropReceipts(record);
      if (kindOf(record) === "loop") await tracker.finishRound(record);
    },
    clearProgress: async (job) => {
      const record = jobs.get(String(job.id));
      if (!record) return;
      settleCleanup(record);
      appendLog({
        event: "done",
        job: record.id,
        key: record.key,
        session: record.session,
        code: record.code ?? null,
        elapsedMs: now() - roundStartedAt(record),
        handled: true,
      });
      await turnProgress.clearProgress(record);
    },
    emitNotice: async (code, subject) => {
      const record = latestJobFor(subject);
      try {
        await notices.emit({
          head: messageText(code, now()),
          text: record ? identifierLine(record, registry.loopFor(record.id) ?? record.loop) : subject,
          text: record
            ? identifierLine(record, registry.loopFor(record.id) ?? record.loop)
            : subject,
          group: SYSTEM_GROUP,
          botId: botIdOfJob(record),
          at: now(),
        });
      } catch (error) {
        log("warn", "round-terminated-notice", errorMessage(error));
      }
    },
    finishLoopRound: async (job) => {
      const record = jobs.get(String(job.id));
      if (!record) return;
      settleCleanup(record);
      await tracker.finishRound(record);
    },
    drainInbox: () => turn.drainInbox(),
    closeSession: async () => {
      throw new Error("effect-not-routed:close-session");
    },
  };
  const supervisors = new ActorSupervisor({
    create: (key: string) =>
      new ConversationActor(key, {
        jobs,
        acceptInboundPolicy: turn.handle,
        facts: (job) => ({
          now: now(),
          prompt: null,
          chunkLimit: adapter.chunkLimit,
          retryIntervalMs: delivery.retryPolicy(job).intervalMs,
          retryWindowLeftMs: delivery.deliveryRetryWindowLeft(job),
        }),
        observe: (job) => {
          if (job.status === "retrying" && job.deliveryRetryAt)
            appendLog({
              event: "delivery-retry-scheduled",
              job: job.id,
              key: job.key,
              at: job.deliveryRetryAt,
            });
          else if (job.status === "failed" && job.error === "reply-failed")
            return delivery.announceUndelivered(job);
        },
        clock: { now },
        timers,
        effects: new ActorEffects(turnEffects(effectPorts)),
      }),
  });
  return {
    repos,
    handle: (inbound: TurnInbound) => supervisors.accept(inbound.key, inbound),
    recover: () => bootRecovery.recover(),
    onReady: () => bootRecovery.onReady(),
    cancel: stop.cancel,
    cancelJob: stop.cancelJob,
    restartJob: stop.restartJob,
    checkRestart: restart.checkRestart,
    drainCommands: commands.drainCommands,
    checkStall: (job: JobRecord) => stallWatch.checkStall(job),
    checkLoopHealth: (job: JobRecord) => loopHealth.checkLoopHealth(job),
    scheduleJob: scheduleRuntime.scheduleJob,
    cancelScheduled: scheduleRuntime.cancelScheduled,
    startDueJobs: scheduleRuntime.startDueJobs,
    startDueDeliveries: () =>
      delivery.startDueDeliveries((job) => routeEvent(job.key, job.id, { type: "timer" })),
    startDueLoops: loopRunner.startDueLoops,
    notices,
    prompts,
    redeliver: delivery.redeliver,
    stats: () => ({ running: registry.runningCount(), pending: jobs.queuedCount() }),
    pruneLogs: () => statePrune.pruneLogs(),
    log,
  };
}
