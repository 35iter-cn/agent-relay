import * as addressSvc from "../adapters/persistence/address.ts";
import * as querySvc from "../adapters/persistence/queries.ts";
import * as writeSvc from "../adapters/persistence/write.ts";
import * as soulSvc from "../adapters/persistence/souls.ts";
import * as promptSvc from "../adapters/persistence/prompt-files.ts";
import * as historySvc from "../adapters/persistence/loop-history.ts";
import * as commandSvc from "../infra/fs/command-queue.ts";
import * as mediaSvc from "../infra/fs/media.ts";
import * as attachmentSvc from "../infra/fs/attachments.ts";
import * as retentionSvc from "../infra/fs/retention.ts";
import * as pruneSvc from "../infra/sqlite/prune.ts";
import * as noticeTargetSvc from "../adapters/slack/notice-target.ts";
import * as workerSignalSvc from "../adapters/workers/signals.ts";
import * as relayBinSvc from "../adapters/workers/relay-bin.ts";
import * as fsSvc from "../infra/fs/fs.ts";
import * as bootSvc from "../infra/process/boot.ts";
import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendDailyJsonl, createLog } from "../infra/logging/log.ts";
import {
  BUDGET_GRACE_MS,
  LOOP_NOTICE_MAX,
  LOOP_NOTICE_MS,
  LOOP_PARK_MS,
  LOOP_RENOTICE_MS,
  POOL_ENABLED,
  POOL_FIRST_FRAME_MS,
  POOL_MAX_AGE_MS,
  POOL_MAX_SESSIONS,
  RESTART_SETTLE_MS,
  RESTART_WAIT_MS,
  ROUND_MAX_MS,
  STALL_CHECK_MS,
  STALL_SILENCE_MS,
  STALL_TOOL_MS,
  SYNTHETIC_SETTLE_MS,
  THREAD_RETENTION_MS,
  WORKER_IDLE_MS,
} from "../application/shared/limits.ts";
import { isoAt } from "../domain/shared/time.ts";
import { pruneOldFiles } from "../infra/fs/retention.ts";
import { ensurePrivateDir } from "../infra/fs/fs.ts";
import { pruneStateDb } from "../infra/sqlite/prune.ts";
import { readBootId, shouldAnnounceBoot } from "../infra/process/boot.ts";
import { ctxOf, isFinished } from "../domain/jobs/model.ts";
import { readProcStartTicks } from "../adapters/shared/proc.ts";
import { nextAction } from "../domain/jobs/next-action.ts";
import { openStateDb } from "../infra/sqlite/db.ts";
import { createRepositories } from "../adapters/persistence/repositories.ts";
import { addressKey, addressOfJob } from "../adapters/persistence/address.ts";
import { conversationIdForKey, parseRoundKey, roundFor } from "../adapters/persistence/queries.ts";
import { messageText } from "../domain/replies.ts";
import { createNoticeService } from "../application/use-cases/notice-emit.ts";
import { loopBotId } from "../domain/loops/model.ts";
import { pruneHistory } from "../adapters/persistence/loop-history.ts";
import { createPrompts } from "../application/prompts/assemble.ts";
import { createPromptStore } from "../adapters/persistence/prompt-files.ts";
import { createSessionRegistry } from "../application/shared/session-registry.ts";
import { createRunHandles } from "../application/shared/runtime.ts";
import { ASK_DECLINE_LIMIT, DELIVERY_BACKOFF_MS, LOOP_GROUP, SYSTEM_GROUP } from "../application/shared/consts.ts";
import { createCommands } from "../application/use-cases/command-handle.ts";
import { createDelivery } from "../application/use-cases/delivery-deliver.ts";
import { createRestart } from "../application/use-cases/restart-handle.ts";
import { createScheduler } from "../application/use-cases/schedule-job.ts";
import { createLoopRunner } from "../application/use-cases/loop-run.ts";
import { createStop } from "../application/use-cases/turn-stop.ts";
import { createTurn } from "../application/use-cases/inbound-accept.ts";
import { createWatch } from "../application/use-cases/turn-watch.ts";
import { createWorkers } from "../application/use-cases/workers.ts";
import { createBootRecovery } from "../application/use-cases/boot-recover.ts";
import { createStatePrune } from "../application/use-cases/state-prune.ts";
import type { PlatformAdapter } from "../application/contracts/messaging.ts";
import type { RelayConfig } from "../application/contracts/config.ts";

const RETENTION_MS = 72 * 3_600_000;
const COMMAND_TTL_MS = 10 * 60_000;

export function createCore({ adapter, config, deps = {} }: { adapter: PlatformAdapter; config: RelayConfig; deps?: Record<string, any> }) {
  const now = deps.now ?? (() => Date.now());
  const instanceId = deps.instanceId ?? randomUUID();
  const spawn = deps.spawn ?? spawnProcess;
  const readStartTicks = deps.readStartTicks ?? readProcStartTicks;
  const readBootIdImpl = deps.readBootId ?? readBootId;
  const kill = deps.kill ?? ((target: any, signal: any) => process.kill(target, signal));
  const probeAlive = deps.probeAlive ?? ((pid: any) => {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error: any) {
      return error?.code === "EPERM";
    }
  });
  const log = deps.log ?? createLog();
  const stallGraceMs = deps.stallGraceMs ?? 5_000;
  const exitProcess = deps.exit ?? ((code: any) => process.exit(code));
  const timings = {
    stallMs: STALL_SILENCE_MS,
    toolStallMs: STALL_TOOL_MS,
    checkMs: STALL_CHECK_MS,
    budgetGraceMs: BUDGET_GRACE_MS,
    firstFrameMs: POOL_FIRST_FRAME_MS,
    roundMaxMs: ROUND_MAX_MS,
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
  const poolOpts = {
    enabled: POOL_ENABLED,
    maxSessions: POOL_MAX_SESSIONS,
    maxAgeMs: POOL_MAX_AGE_MS,
    firstFrameMs: timings.firstFrameMs,
  };
  const deliveryBackoff = Number.isFinite(deps.deliveryRetryMs)
    ? DELIVERY_BACKOFF_MS.map(() => deps.deliveryRetryMs)
    : Array.isArray(deps.deliveryBackoffMs)
      ? deps.deliveryBackoffMs
      : DELIVERY_BACKOFF_MS;
  const stateDbFile = deps.db ? null : (typeof config.stateDb === "function" ? config.stateDb() : config.stateDb ?? null);
  const db = deps.db ?? openStateDb(stateDbFile ?? join(config.configDir, "relay-slack.db"));
  const repos = deps.repos ?? createRepositories(db);
  const { jobs, convs, loops, seen, meta, restart: restartRepo, notices: noticeRepo } = repos;
  const loopHistoryDir = config.loopHistoryDir ?? join(config.configDir, "loops");
  const notices = deps.notices ?? createNoticeService({ store: noticeRepo, adapter, now, log });
  const prompts = deps.prompts ?? createPrompts({
    store: createPromptStore({ dir: config.promptsDir, userDir: config.userPromptsDir, log }),
    dir: config.promptsDir,
    userDir: config.userPromptsDir,
    log,
    cli: config.cli,
    configDir: config.configDir,
  });
  const workerIdleMs = Number.isFinite(deps.workerIdleMs) ? deps.workerIdleMs : WORKER_IDLE_MS;
  const syntheticSettleMs = Number.isFinite(deps.syntheticSettleMs) ? deps.syntheticSettleMs : SYNTHETIC_SETTLE_MS;
  const logDir = join(config.logDir, adapter.name);
  const commandDir = config.commandDir();
  ensurePrivateDir(logDir);
  ensurePrivateDir(commandDir);

  const isoNow = () => isoAt(now());
  const backlogLimit = Number(deps.backlogLimit ?? 200);

  /** The bare identifier line under a notice: job id, plus the loop round when there is one. */
  function identifierLine(job: any) {
    const loop = job?.loop;
    if (!loop?.id) return String(job?.id ?? "");
    return `${job.id} · ${loop.id} round ${loop.round}`;
  }

  function appendLog(record: any) {
    appendDailyJsonl(logDir, record, { now });
  }

  function sessionBound(entry: any) {
    return Boolean(entry?.harnessSessionId || entry?.harnessSessionFile);
  }

  function latestJobFor(key: any) {
    return jobs.latestForKey(key);
  }

  function botIdOfJob(job: any) {
    if (job?.inbound?.botId) return String(job.inbound.botId);
    if (job?.loop?.id) {
      const loop = loops.get(job.loop.id);
      if (loop) return loopBotId(loop);
    }
    const match = String(job?.key ?? "").match(/^slack-\d+-([a-z][a-z0-9-]{0,15})$/);
    return match?.[1] ?? "pi";
  }

  const services = {
    ...addressSvc, ...querySvc, ...writeSvc, ...soulSvc, ...promptSvc, ...historySvc,
    ...commandSvc, ...mediaSvc, ...attachmentSvc, ...retentionSvc, ...pruneSvc,
    ...noticeTargetSvc, ...workerSignalSvc, ...relayBinSvc, ...fsSvc,
    shouldAnnounceBoot: bootSvc.shouldAnnounceBoot,
    selfChain: () => process.env.AGENT_RELAY_SELF_CHAIN,
  };
  const registry = createSessionRegistry(db, services);
  const handles = createRunHandles();
  const {
    workers, pools, poolByKey, idleTimers, sessionDelivery, syntheticBuffers,
    slotFor, mapGet, mapHas, mapSet, mapDelete,
  } = registry;
  const {
    running, notes, runtimeInbounds, children, stallTimers, sessionJobHandlers, progressPromises, lastDeliveredText,
  } = handles;

  let turn: any;
  let stop: any;
  let schedule: any;
  let delivery: any;

  const restart: any = createRestart({
    jobs, restartRepo, notices, log, appendLog, now, isoNow, exitProcess, restartOpts,
  });

  const watch: any = createWatch({
    services,
    terminate: (...args: any[]) => stop.terminate(...args),
    convs, timings, now, isoNow, appendLog, notices, log, botIdOfJob, identifierLine, stallTimers, progressPromises, adapter,
  });

  const workersModule: any = createWorkers({
    services,
    drainInbox: (...args: any[]) => turn.drainInbox(...args),
    isAnswerSegment: (...args: any[]) => delivery.isAnswerSegment(...args),
    keyIsBusy: (...args: any[]) => turn.keyIsBusy(...args),
    probe: (...args: any[]) => turn.probe(...args),
    releaseWaiter: (...args: any[]) => turn.releaseWaiter(...args),
    sendAnswerSegment: (...args: any[]) => delivery.sendAnswerSegment(...args),
    adapter, config, deps, now, spawn, log, timings, db,
    workers, pools, poolByKey, idleTimers, children, sessionDelivery, sessionJobHandlers,
    syntheticBuffers, lastDeliveredText, running, mapGet, mapSet, mapDelete,
    workerIdleMs, syntheticSettleMs, isoNow, appendLog, botIdOfJob, instanceId, poolOpts, jobs, convs,
  });

  stop = createStop({
    services,
    clearProgress: watch.clearProgress,
    clearSyntheticBuffer: workersModule.clearSyntheticBuffer,
    clearTurnWaiting: watch.clearTurnWaiting,
    drainInbox: (...args: any[]) => turn.drainInbox(...args),
    dropQueued: (...args: any[]) => delivery.dropQueued(...args),
    dropReceipts: (...args: any[]) => turn.dropReceipts(...args),
    isScheduled: (...args: any[]) => schedule.isScheduled(...args),
    latestJobFor,
    loopOfRound: (...args: any[]) => schedule.loopOfRound(...args),
    notRunningText: (...args: any[]) => delivery.notRunningText(...args),
    replyToJob: (...args: any[]) => delivery.replyToJob(...args),
    sendContext: (...args: any[]) => delivery.sendContext(...args),
    mapGet, mapHas, children, notes, kill, probeAlive, appendLog, log, isoNow, now, notices,
    prompts, db, stallGraceMs, identifierLine, botIdOfJob, running, workers, adapter, jobs, convs,
  });

  const scheduleDeps = {
    services,
    acceptJob: (...args: any[]) => turn.acceptJob(...args),
    drainInbox: (...args: any[]) => turn.drainInbox(...args),
    keyIsBusy: (...args: any[]) => turn.keyIsBusy(...args),
    steerIntoRunning: (...args: any[]) => turn.steerIntoRunning(...args),
    db, adapter, notices, log, appendLog, isoNow, now, config, running, sessionBound, botIdOfJob, loopHistoryDir,
    jobs, convs, loops, seen, meta, noticeRepo,
  };
  schedule = { ...createScheduler(scheduleDeps), ...createLoopRunner(scheduleDeps) };

  delivery = createDelivery({
    services,
    adapter, notices, log, appendLog, isoNow, now, latestJobFor, lastDeliveredText, deliveryBackoff,
    botIdOfJob, clearProgress: watch.clearProgress, keyIsBusy: (...args: any[]) => turn.keyIsBusy(...args),
    db, jobs, convs, noticeRepo,
  });

  turn = createTurn({
    services,
    acquireWorker: (...args: any[]) => workersModule.acquireWorker(...args),
    armStallTimer: watch.armStallTimer,
    clearProgress: watch.clearProgress,
    clearSyntheticBuffer: workersModule.clearSyntheticBuffer,
    clearTurnWaiting: watch.clearTurnWaiting,
    deliver: delivery.deliver,
    deliverRound: delivery.deliverRound,
    deliverRoundMessage: delivery.deliverRoundMessage,
    disarmStallTimer: watch.disarmStallTimer,
    finishRound: schedule.finishRound,
    identifierLine,
    interrupt: stop.interrupt,
    isAnswerSegment: delivery.isAnswerSegment,
    isScheduledLike: schedule.isScheduledLike,
    loopOfRound: schedule.loopOfRound,
    markTurnStarted: watch.markTurnStarted,
    markTurnWaiting: watch.markTurnWaiting,
    pruneSeen: schedule.pruneSeen,
    rememberDeliveryCtx: workersModule.rememberDeliveryCtx,
    roundStartedAt: watch.roundStartedAt,
    roundTargetOf: schedule.roundTargetOf,
    scheduleIdleClose: workersModule.scheduleIdleClose,
    scheduledBrief: schedule.scheduledBrief,
    scheduledFields: schedule.scheduledFields,
    sendAnswerSegment: delivery.sendAnswerSegment,
    settleRoundDelivery: delivery.settleRoundDelivery,
    startProgress: watch.startProgress,
    adapter, config, deps, now, instanceId, spawn, log, timings, db,
    notices, prompts, children, workers, pools, poolByKey, idleTimers, notes, runtimeInbounds, running,
    sessionJobHandlers, progressPromises, sessionDelivery, syntheticBuffers, lastDeliveredText,
    mapGet, mapHas, mapSet, mapDelete, slotFor, workerIdleMs, syntheticSettleMs, isoNow, appendLog,
    botIdOfJob, sessionBound, readStartTicks, backlogLimit, poolOpts, jobs, convs, seen,
  } as any);
  const commands: any = createCommands({
    services,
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
    adapter, config, notices, log, appendLog, now, exitProcess, commandDir, db, isoNow, jobs, loops, convs, restartRepo,
  });

  const bootRecovery = createBootRecovery({
    services,
    schedule, turn, stop, delivery, restart, jobs, loops, meta, notices, adapter, log, appendLog, now, isoNow,
    instanceId, readStartTicks, probeAlive, kill, readBootIdImpl,
  });
  const statePrune = createStatePrune({ services, now, logDir, commandDir, loopHistoryDir, db, convs, adapter, log });
  const { recover, onReady } = bootRecovery;

  return {
    repos,
    handle: turn.handle,
    recover,
    onReady,
    cancel: stop.cancel,
    cancelJob: stop.cancelJob,
    restartJob: stop.restartJob,
    checkRestart: restart.checkRestart,
    drainCommands: commands.drainCommands,
    checkStall: watch.checkStall,
    checkLoopHealth: watch.checkLoopHealth,
    checkBudget: watch.checkBudget,
    budgetOf: watch.budgetOf,
    scheduleJob: schedule.scheduleJob,
    cancelScheduled: schedule.cancelScheduled,
    startDueJobs: schedule.startDueJobs,
    startDueDeliveries: delivery.startDueDeliveries,
    startDueLoops: schedule.startDueLoops,
    notices,
    prompts,
    redeliver: delivery.redeliver,
    stats: () => ({ running: running.size, pending: jobs.queuedCount() }),
    pruneLogs: statePrune.pruneLogs,
    log,
  };
}