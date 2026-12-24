import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendDailyJsonl, createLog } from "../infra/shared/log.ts";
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
} from "../infra/shared/limits.ts";
import { isoAt } from "../domain/shared/time.ts";
import { pruneOldFiles } from "../infra/shared/retention.ts";
import { ensurePrivateDir } from "../infra/shared/fs.ts";
import { pruneStateDb } from "../infra/state/prune.ts";
import { readBootId, shouldAnnounceBoot } from "../infra/shared/boot.ts";
import { ctxOf, isFinished } from "../domain/jobs/model.ts";
import { readProcStartTicks } from "../infra/proc.ts";
import { nextAction } from "../domain/jobs/next-action.ts";
import { openStateDb } from "../infra/state/db.ts";
import { createRepositories } from "../infra/state/repositories.ts";
import { addressKey, addressOfJob } from "../infra/state/address.ts";
import { conversationIdForKey, parseRoundKey, roundFor } from "../infra/state/queries.ts";
import { messageText } from "../domain/replies.ts";
import { createNoticeService } from "../domain/notices/service.ts";
import { loopBotId } from "../domain/loops/model.ts";
import { pruneHistory } from "../infra/loops/history.ts";
import { createPrompts } from "./prompts.ts";
import { createSessionRegistry } from "./session-registry.ts";
import { createRunHandles } from "./runtime.ts";
import { ASK_DECLINE_LIMIT, DELIVERY_BACKOFF_MS, LOOP_GROUP, SYSTEM_GROUP } from "./consts.ts";
import { createCommands } from "./commands.ts";
import { createDelivery } from "./delivery.ts";
import { createRestart } from "./restart.ts";
import { createSchedule } from "./schedule.ts";
import { createStop } from "./stop.ts";
import { createTurn } from "./turn.ts";
import { createWatch } from "./watch.ts";
import { createWorkers } from "./workers.ts";

/** Re-exported for the tests that pin the worker idle policy; the values live in limits. */
export { SYNTHETIC_SETTLE_MS, WORKER_IDLE_MS };
export { ASK_DECLINE_LIMIT, DELIVERY_BACKOFF_MS, LOOP_GROUP, SYSTEM_GROUP };

const RETENTION_MS = 72 * 3_600_000;
const COMMAND_TTL_MS = 10 * 60_000;

export function createCore({ adapter, config, deps = {} }: any) {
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
  const prompts = deps.prompts ?? createPrompts({ dir: config.promptsDir, userDir: config.userPromptsDir, log, cli: config.cli, configDir: config.configDir });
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

  const registry = createSessionRegistry(db);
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
    terminate: (...args: any[]) => stop.terminate(...args),
    convs, timings, now, isoNow, appendLog, notices, log, botIdOfJob, identifierLine, stallTimers, progressPromises, adapter,
  });

  const workersModule: any = createWorkers({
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

  schedule = createSchedule({
    acceptJob: (...args: any[]) => turn.acceptJob(...args),
    drainInbox: (...args: any[]) => turn.drainInbox(...args),
    keyIsBusy: (...args: any[]) => turn.keyIsBusy(...args),
    steerIntoRunning: (...args: any[]) => turn.steerIntoRunning(...args),
    db, adapter, notices, log, appendLog, isoNow, now, config, running, sessionBound, botIdOfJob, loopHistoryDir,
    jobs, convs, loops, seen, meta, noticeRepo,
  });

  delivery = createDelivery({
    adapter, notices, log, appendLog, isoNow, now, latestJobFor, lastDeliveredText, deliveryBackoff,
    botIdOfJob, clearProgress: watch.clearProgress, keyIsBusy: (...args: any[]) => turn.keyIsBusy(...args),
    db, jobs, convs, noticeRepo,
  });

  turn = createTurn({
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
  });

  const commands: any = createCommands({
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

  async function recover() {
    schedule.migrateScheduledPrompts();
    let touched = 0;
    for (const loop of loops.list()) {
      if (loop?.state !== "deleted" || schedule.loopBusy(loop.id)) continue;
      schedule.purgeLoopEverywhere(loop.id);
    }
    /** Orphan pooled process pids — SIGTERM once after jobs are interrupted (C-7 / AC-10). */
    const orphanPoolPids = new Set<any>();
    /** Jobs cut down by this boot: resume with `<developer kind="restart">`, no interrupt notice. */
    const resumeAfter: any[] = [];
    for (const job of jobs.list()) {
      try {
        if (isFinished(job) || job.status === "interrupted") {
          // A job finished in a crash window leaves its progress mark and its steer receipts on
          // messages no later turn touches; this start is the last chance to take them off.
          if (job.progress || (job.receipts ?? []).length) {
            if (job.progress) {
              try {
                await adapter.onProgressDone(ctxOf(job));
              } catch (error: any) {
                log("warn", "progress-done", String(error?.message ?? error));
              }
              job.progress = null;
            }
            await turn.dropReceipts(job);
            touched += 1;
          }
          continue;
        }
        if (job.instanceId === instanceId) continue;
        const action = nextAction(job, { canEdit: true, chunkLimit: adapter.chunkLimit, media: delivery.mediaFor(job), readStartTicks, probeAlive });
        if (action.type === "none") continue;
        if (action.type === "rerun") {
          job.status = "queued";
          touched += 1;
          continue;
        }
        if (action.type === "interrupt-pooled") {
          // Do not kill shared pid per job; collect once for orphan SIGTERM.
          if (action.pid) orphanPoolPids.add(action.pid);
          await stop.interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "reap-then-interrupt") {
          await stop.reapWorker(action.pid);
          await stop.interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "interrupt") {
          await stop.interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "resend") {
          await delivery.deliver(job);
          touched += 1;
          continue;
        }
        if (action.type === "retry-delivery") {
          job.status = "answered";
          await delivery.deliver(job);
          touched += 1;
          continue;
        }
        job.answer = undefined;
        job.progress = null;
        touched += 1;
      } catch (error: any) {
        log("error", "recover-job", job.id, String(error?.message ?? error));
      }
    }
    for (const pid of orphanPoolPids) {
      try {
        kill(-pid, "SIGTERM");
        appendLog({ event: "orphan-pool-term", pid });
      } catch {
        try {
          kill(pid, "SIGTERM");
        } catch {}
      }
    }
    // One successor per key: a crash window can leave several rows, but only the latest
    // session continues — older interrupted rounds stay interrupted.
    const resumedKeys = new Set();
    for (const job of resumeAfter.slice().reverse()) {
      const key = String(job.key ?? "");
      if (!key || resumedKeys.has(key)) continue;
      resumedKeys.add(key);
      try {
        const next = stop.spawnSuccessor(job, key, "");
        next.auto = "boot-resume";
        appendLog({ event: "boot-resume", job: next.id, from: job.id, key });
        touched += 1;
      } catch (error: any) {
        log("error", "boot-resume", job.id, String(error?.message ?? error));
      }
    }
    pauseLegacySchedules();
    turn.drainInbox();
    return touched;
  }

  function pauseLegacySchedules() {
    const legacy: any[] = loops.list().filter((loop: any) => loop && loop.state === "armed" && !String(loop.cron ?? "").trim());
    if (!legacy.length) return 0;
    for (const loop of legacy) {
      loop.state = "paused";
      const at = now();
      notices
        .emit({ head: messageText("N2001", at), text: loop.id, group: SYSTEM_GROUP, at })
        .catch((error: any) => log("warn", "legacy-schedule-notice", String(error?.message ?? error)));
    }
    log("warn", "legacy-schedule-paused", legacy.map((loop) => loop.id).join(","));
    return legacy.length;
  }

  async function onReady() {
    await restart.closeRestartSlot();
    if (adapter.bootNotice === false) return false;
    const bootId = readBootIdImpl();
    if (!bootId) {
      log("warn", "boot-notice", "no-boot-id");
      return false;
    }
    if (!shouldAnnounceBoot(meta.bootNotice()?.bootId ?? null, bootId)) return false;
    const at = now();
    try {
      const notice = await notices.emit({ head: messageText("N1001", at), group: SYSTEM_GROUP, at });
      meta.setBootNotice({ bootId, at: isoAt(at), noticeId: notice.id });
      log("info", "boot-notice", bootId, notice.id);
      return true;
    } catch (error: any) {
      log("error", "boot-notice", String(error?.message ?? error));
      return false;
    }
  }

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
    pruneLogs: () => {
      const logs = pruneOldFiles(logDir, RETENTION_MS, now());
      pruneOldFiles(commandDir, COMMAND_TTL_MS, now());
      const roundsHistory = pruneHistory(loopHistoryDir, now());
      const prunedJobs = pruneStateDb(db, now());
      const prunedConvs = convs.prune(now(), THREAD_RETENTION_MS);
      if (prunedConvs.dropped > 0 || prunedConvs.threads > 0) {
        log("info", "convs-pruned", `dropped=${prunedConvs.dropped}`, `threadSpeak=${prunedConvs.threads}`);
      }
      try {
        const pruned = adapter.prune();
        if (pruned && typeof pruned.catch === "function") pruned.catch((error: any) => log("warn", "prune", String(error?.message ?? error)));
      } catch (error: any) {
        log("warn", "prune", String(error?.message ?? error));
      }
      return { logs, jobs: prunedJobs, roundsHistory };
    },
    log,
  };
}