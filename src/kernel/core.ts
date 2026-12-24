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
  const repos = createRepositories(db);
  const { jobs, convs, loops, seen, meta, restart: restartRepo, notices: noticeRepo } = repos;
  const loopHistoryDir = config.loopHistoryDir ?? join(config.configDir, "loops");
  const notices = deps.notices ?? createNoticeService({ store: noticeRepo, adapter, now, log });
  const prompts = deps.prompts ?? createPrompts({ dir: config.promptsDir, userDir: config.userPromptsDir, log, cli: config.cli, configDir: config.configDir });
  const children = new Map();
  const stallTimers = new Map();
  const workers = new Map();
  /** poolId → ACP pool (grok; pooling is the only grok mode). */
  const pools = new Map();
  /** row address (`c:N`/`r:N`) or transitional display key → { poolId, sessionId }. */
  const poolByKey = new Map();
  const idleTimers = new Map();
  const notes = new Map();
  const runtimeInbounds = new Map();
  const running = new Set();
  /** Per-slot job event handler while a user (or synthetic) job owns the session fanout. */
  const sessionJobHandlers = new Map();
  /** jobId → in-flight progress reaction promise (not persisted on the job). */
  const progressPromises = new Map();
  /** slot → { worker, off } for the durable per-session delivery listener. */
  const sessionDelivery = new Map();
  /** slot → { text, timer, openTool } for in-flight orphan synthetic buffering. */
  const syntheticBuffers = new Map();
  /** slot → last delivered body, in-process only; feeds the synthetic-duplicate log, never the send decision. */
  const lastDeliveredText = new Map();

  /**
   * Runtime Map keys: with a db, prefer `c:N`/`r:N`; fall back to the display key before a row exists.
   * get accepts both keys, so the worker is not lost around stamping the row id.
   */
  function slotFor(key: any, job: any = null) {
    if (!db) return key;
    let address = addressOfJob(job);
    if (!address && key) {
      const conversationId = conversationIdForKey(db, key);
      if (conversationId != null) address = { conversationId: Number(conversationId) };
      else {
        const parsed = parseRoundKey(key);
        const round = parsed ? roundFor(db, parsed.loopId, parsed.round) : null;
        if (round?.id != null) address = { loopRoundId: Number(round.id) };
      }
    }
    return addressKey(address) ?? key;
  }

  function mapGet(map: any, key: any, job: any = null) {
    const slot = slotFor(key, job);
    if (map.has(slot)) return map.get(slot);
    if (slot !== key && map.has(key)) return map.get(key);
    return undefined;
  }

  function mapHas(map: any, key: any, job: any = null) {
    const slot = slotFor(key, job);
    return map.has(slot) || (slot !== key && map.has(key));
  }

  function mapSet(map: any, key: any, value: any, job: any = null) {
    const slot = slotFor(key, job);
    map.set(slot, value);
    if (slot !== key) map.delete(key);
    return slot;
  }

  function mapDelete(map: any, key: any, job: any = null) {
    const slot = slotFor(key, job);
    map.delete(slot);
    if (slot !== key) map.delete(key);
  }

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

  /**
   * A conversation is warm when the state already holds its harness handle: the file path
   * an ACP-free harness resumes by (pi, omp) or the session id the server-side harnesses
   * need (grok, opencode). Nothing here knows where a harness keeps its sessions.
   */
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

  const rt: any = {
    adapter, config, deps, now, instanceId, spawn, readStartTicks, readBootIdImpl, kill, probeAlive,
    log, stallGraceMs, exitProcess, timings, restartOpts, poolOpts, deliveryBackoff, db, repos, jobs, convs, loops, seen, meta, restartRepo, noticeRepo,
    notices, prompts, children, stallTimers, workers, pools, poolByKey, idleTimers,
    notes, runtimeInbounds, running, sessionJobHandlers, progressPromises, sessionDelivery,
    syntheticBuffers, lastDeliveredText, slotFor, mapGet, mapHas, mapSet, mapDelete, workerIdleMs,
    syntheticSettleMs, logDir, commandDir, isoNow, backlogLimit, identifierLine, appendLog,
    sessionBound, latestJobFor, botIdOfJob, loopHistoryDir,
  };
  // Sequential: delivery destructures clearProgress (watch) and keyIsBusy (turn), so those
  // must be on rt before delivery is created.
  Object.assign(rt, createRestart(rt));
  Object.assign(rt, createWatch(rt));
  Object.assign(rt, createTurn(rt));
  Object.assign(rt, createWorkers(rt));
  Object.assign(rt, createStop(rt));
  Object.assign(rt, createSchedule(rt));
  Object.assign(rt, createDelivery(rt));
  Object.assign(rt, createCommands(rt));

  async function recover() {
    rt.migrateScheduledPrompts();
    let touched = 0;
    for (const loop of loops.list()) {
      if (loop?.state !== "deleted" || rt.loopBusy(loop.id)) continue;
      rt.purgeLoopEverywhere(loop.id);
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
            await rt.dropReceipts(job);
            touched += 1;
          }
          continue;
        }
        if (job.instanceId === instanceId) continue;
        const action = nextAction(job, { canEdit: true, chunkLimit: adapter.chunkLimit, media: rt.mediaFor(job), readStartTicks, probeAlive });
        if (action.type === "none") continue;
        if (action.type === "rerun") {
          job.status = "queued";
          touched += 1;
          continue;
        }
        if (action.type === "interrupt-pooled") {
          // Do not kill shared pid per job; collect once for orphan SIGTERM.
          if (action.pid) orphanPoolPids.add(action.pid);
          await rt.interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "reap-then-interrupt") {
          await rt.reapWorker(action.pid);
          await rt.interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "interrupt") {
          await rt.interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "resend") {
          await rt.deliver(job);
          touched += 1;
          continue;
        }
        if (action.type === "retry-delivery") {
          job.status = "answered";
          await rt.deliver(job);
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
        const next = rt.spawnSuccessor(job, key, "");
        next.auto = "boot-resume";
        appendLog({ event: "boot-resume", job: next.id, from: job.id, key });
        touched += 1;
      } catch (error: any) {
        log("error", "boot-resume", job.id, String(error?.message ?? error));
      }
    }
    pauseLegacySchedules();
    rt.drainInbox();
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
    await rt.closeRestartSlot();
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
    handle: rt.handle,
    recover,
    onReady,
    cancel: rt.cancel,
    cancelJob: rt.cancelJob,
    restartJob: rt.restartJob,
    checkRestart: rt.checkRestart,
    drainCommands: rt.drainCommands,
    checkStall: rt.checkStall,
    checkLoopHealth: rt.checkLoopHealth,
    checkBudget: rt.checkBudget,
    budgetOf: rt.budgetOf,
    scheduleJob: rt.scheduleJob,
    cancelScheduled: rt.cancelScheduled,
    startDueJobs: rt.startDueJobs,
    startDueDeliveries: rt.startDueDeliveries,
    startDueLoops: rt.startDueLoops,
    notices,
    prompts,
    redeliver: rt.redeliver,
    stats: () => ({ running: running.size, pending: jobs.queuedCount() }),
    pruneLogs: () => {
      const logs = pruneOldFiles(logDir, RETENTION_MS, now());
      pruneOldFiles(commandDir, COMMAND_TTL_MS, now());
      const roundsHistory = pruneHistory(loopHistoryDir, now());
      const prunedJobs = pruneStateDb(db, now());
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