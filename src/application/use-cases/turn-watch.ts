import type { NoticeService } from "./notice-emit.ts";
import type { ApplicationServices } from "../contracts/services.ts";
import type { AppendLog, BoolCallback, ConversationStore, IsoNow, JobStore, KeyBusy, JobCallback, JobDelivery, JobVoidCallback, LatestJobLookup, LoopStore, MapOps, MetaStore, NoticeRepositoryPort, Now, PoolRegistry, RunningSet, SeenStore, ProgressPromises, StallTimerMap, WorkerRegistry, JobRecord} from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { ctxOf, kindOf } from "../../domain/jobs/model.ts";
import { messageText } from "../../domain/replies.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";

const BUDGET_OVERRIDE_CAP = 2;
const BUDGET_NOTICE_RATIO = 0.75;

export interface WatchDeps {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  convs: ConversationStore;
  identifierLine: JobCallback;
  isoNow: () => string;
  log: Log;
  notices: NoticeService;
  now: () => number;
  progressPromises: ProgressPromises;
  services: ApplicationServices;
  stallTimers: StallTimerMap;
  terminate: (key: string, code: string, job: JobRecord) => Promise<unknown>;
  timings: Record<string, number>;
}

export function createWatch(deps: WatchDeps) {
  const { terminate } = deps;
  const { services, convs, timings, now, isoNow, appendLog, notices, log, botIdOfJob, identifierLine, stallTimers, progressPromises, adapter } = deps;

  function sessionFileFor(key: any) {
    const file = convs.get(key)?.harnessSessionFile ?? null;
    return file || null;
  }

  function fallbackActivityAt(job: any, key: any) {
    const file = sessionFileFor(key);
    if (file) {
      try {
        return services.fileMtimeMs(file);
      } catch {}
    }
    return job.lease?.startedAt ?? Date.parse(job.createdAt);
  }

  function progress(job: any, key: any) {
    const activity = job.activity;
    if (activity && Number.isFinite(activity.at)) {
      return activity.open ? { kind: "tool", at: activity.at, tool: activity.open } : { kind: "entry", at: activity.at, tool: null };
    }
    const signal = services.readSessionSignal(sessionFileFor(key)!) as any;
    if (signal.ok) {
      if (signal.open && Number.isFinite(signal.open.startedAt)) return { kind: "tool", at: signal.open.startedAt, tool: signal.open };
      if (Number.isFinite(signal.lastEntryAt)) return { kind: "entry", at: signal.lastEntryAt, tool: null };
    }
    return { kind: "fallback", at: fallbackActivityAt(job, key), tool: null };
  }

  async function checkStall(job: any) {
    if (job.status !== "running" || job.stallNotifiedAt) return null;
    const activity = progress(job, job.key);
    // Before first content frame: firstFrameMs applies only when there is no real
    // tool/entry activity yet (session-file or event). Pi e2e / RPC still stall on tools.
    if (job.waitingFirstFrame && activity.kind === "fallback") {
      const waitingAt = Number(job.turnWaitingAt) || Number(job.lease?.startedAt) || Date.parse(job.createdAt);
      const silenceMs = now() - waitingAt;
      if (!Number.isFinite(silenceMs) || silenceMs < timings.firstFrameMs) return null;
      job.stallNotifiedAt = isoNow();
      job.stallSilenceMs = silenceMs;
      job.stallReason = "first_frame";
      job.stallTool = null;
      job.stallRunningMs = null;
      job.lastActivityAt = isoAt(waitingAt);
      appendLog({ event: "stall", job: job.id, key: job.key, session: job.session, silenceMs, reason: job.stallReason, pid: job.lease?.pid ?? null });
      try {
        const noticedAt = now();
        return await notices.emit({
          head: messageText("N3001", noticedAt),
          text: identifierLine(job),
          group: SYSTEM_GROUP,
          botId: botIdOfJob(job),
          at: noticedAt,
        });
      } catch (error: any) {
        log("error", "stall-notify", String(error?.message ?? error));
        return null;
      }
    }
    const { kind, at, tool } = activity;
    const silenceMs = now() - at;
    if (!Number.isFinite(silenceMs)) return null;
    const declared = services.declaredTimeoutMs(tool);
    if (declared !== null && silenceMs < declared + services.TOOL_GRACE_MS) return null;
    if (silenceMs < (kind === "tool" ? timings.toolStallMs : timings.stallMs)) return null;
    job.stallNotifiedAt = isoNow();
    job.stallSilenceMs = silenceMs;
    job.stallReason = kind === "tool" ? "tool" : kind === "entry" ? "silent" : "fallback";
    job.stallTool = tool?.name ?? null;
    job.stallRunningMs = kind === "tool" ? silenceMs : null;
    job.lastActivityAt = isoAt(at);
    appendLog({ event: "stall", job: job.id, key: job.key, session: job.session, silenceMs, reason: job.stallReason, tool: job.stallTool, callIds: tool?.callIds ?? [], runningMs: job.stallRunningMs, pid: job.lease?.pid ?? null });
    try {
      const noticedAt = now();
      const notice = await notices.emit({
        head: messageText("N3001", noticedAt),
        text: identifierLine(job),
        group: SYSTEM_GROUP,
        botId: botIdOfJob(job),
        at: noticedAt,
      });
      return notice;
    } catch (error: any) {
      log("error", "stall-notify", String(error?.message ?? error));
      return null;
    }
  }

  function roundStartedAt(job: any) {
    return job.lease?.startedAt ?? job.startedAt ?? Date.parse(job.createdAt);
  }

  async function checkLoopHealth(job: any) {
    if (kindOf(job) !== "loop" || job.status !== "running") return null;
    const elapsed = now() - roundStartedAt(job);
    if (!Number.isFinite(elapsed)) return null;
    if (timings.loopParkMs > 0 && elapsed >= timings.loopParkMs) return parkLoopRound(job, elapsed);
    if (!(timings.loopNoticeMs > 0) || elapsed < timings.loopNoticeMs) return null;
    const count = Number(job.loopNoticeCount ?? 0);
    if (count > timings.loopNoticeMax) return null;
    const lastAt = Date.parse(job.loopNoticeAt ?? "");
    if (count > 0 && (!Number.isFinite(lastAt) || now() - lastAt < timings.loopRenoticeMs)) return null;
    job.loopNoticeCount = count + 1;
    job.loopNoticeAt = isoNow();
    appendLog({ event: "loop-running-notice", job: job.id, key: job.key, session: job.session, elapsedMs: elapsed, count: job.loopNoticeCount });
    try {
      const noticedAt = now();
      await notices.emit({
        head: messageText("N3002", noticedAt),
        text: identifierLine(job),
        group: SYSTEM_GROUP,
        botId: botIdOfJob(job),
        at: noticedAt,
      });
    } catch (error: any) {
      log("error", "loop-running-notice", String(error?.message ?? error));
      return null;
    }
    return "noticed";
  }

  async function parkLoopRound(job: any, elapsed: any) {
    if (job.loopParkedAt) return null;
    const { at: lastAt } = progress(job, job.key);
    const billedMinutes = Math.max(0, Math.round((lastAt - roundStartedAt(job)) / 60_000));
    job.loopParkedAt = isoNow();
    job.parkedRoundMinutes = billedMinutes;
    job.cutoffAt = isoAt(lastAt);
    appendLog({ event: "loop-parked", job: job.id, key: job.key, session: job.session, elapsedMs: elapsed, minutes: billedMinutes });
    await terminate(job.key, "E5002", job);
    return "parked";
  }

  function budgetOf(job: any) {
    if (kindOf(job) === "loop") return 0;
    const asked = Number(job.budgetMs);
    if (!Number.isFinite(asked) || asked <= 0) return timings.roundMaxMs;
    return Math.min(asked, timings.roundMaxMs * BUDGET_OVERRIDE_CAP);
  }

  async function checkBudget(job: any) {
    if (job.status !== "running" || job.budgetEndedAt) return null;
    const budget = budgetOf(job);
    if (!(budget > 0)) return null;
    const elapsed = now() - roundStartedAt(job);
    if (elapsed < budget) {
      if (elapsed >= budget * BUDGET_NOTICE_RATIO && !job.budgetNoticedAt) {
        job.budgetNoticedAt = isoNow();
        appendLog({ event: "budget-notice", job: job.id, key: job.key, elapsedMs: elapsed, budgetMs: budget });
        try {
          const noticedAt = now();
          await notices.emit({
            head: messageText("N3002", noticedAt),
            text: identifierLine(job),
            group: SYSTEM_GROUP,
            at: noticedAt,
          });
        } catch (error: any) {
          log("error", "budget-notice", String(error?.message ?? error));
        }
      }
      return null;
    }
    const { tool } = progress(job, job.key);
    if (tool && !job.budgetGracedAt) {
      job.budgetGracedAt = isoNow();
      job.budgetEndsAt = isoAt(now() + timings.budgetGraceMs);
      appendLog({ event: "budget-grace", job: job.id, key: job.key, tool: tool.name ?? null, graceMs: timings.budgetGraceMs });
      return null;
    }
    if (job.budgetGracedAt && now() < Date.parse(job.budgetEndsAt ?? "")) return null;
    job.budgetEndedAt = isoNow();
    job.autoTerminated = isoNow();
    job.cutoffAt = isoAt(now());
    appendLog({ event: "budget-timeout", job: job.id, key: job.key, session: job.session, elapsedMs: elapsed, budgetMs: budget });
    await terminate(job.key, "E5001", job);
    return "terminated";
  }

  function armStallTimer(job: any, key: any) {
    const timer = setInterval(() => {
      checkStall(job)
        .then(() => checkBudget(job))
        .then(() => checkLoopHealth(job))
        .catch((error: any) => log("warn", "stall", String(error?.message ?? error)));
    }, timings.checkMs);
    timer.unref?.();
    stallTimers.set(key, timer);
  }

  function disarmStallTimer(key: any) {
    clearInterval(stallTimers.get(key));
    stallTimers.delete(key);
  }

  function startProgress(job: any) {
    const existing = progressPromises.get(job.id);
    if (existing) return existing;
    const progressPromise = Promise.resolve(adapter.onProgress(ctxOf(job)))
      .then((progress: any) => {
        if (!progress) return null;
        job.progress = progress;
        job.updatedAt = isoNow();
        return progress;
      })
      .catch((error: any) => {
        log("warn", "progress", String(error?.message ?? error));
        return null;
      });
    progressPromises.set(job.id, progressPromise);
    void progressPromise;
    return progressPromise;
  }

  /** A fast turn can finish before `onProgress` resolves; wait for it before removing. */
  async function clearProgress(job: any) {
    const pending = progressPromises.get(job.id);
    if (pending) await pending.catch(() => null);
    progressPromises.delete(job.id);
    try {
      await adapter.onProgressDone(ctxOf(job));
    } catch (error: any) {
      log("warn", "progress-done", String(error?.message ?? error));
    }
    job.progress = null;
  }

  /** Waiting for the first content frame. The reaction is already set at accept; this only gates stall. */
  function markTurnWaiting(job: any) {
    job.waitingFirstFrame = true;
    job.turnWaitingAt = now();
    appendLog({ event: "turn_waiting", job: job.id, key: job.key, session: job.session });
  }

  /** Turn started: only updates activity. The reaction is set at accept and removed at settle. */
  async function markTurnStarted(job: any) {
    const wasWaiting = Boolean(job.waitingFirstFrame);
    job.waitingFirstFrame = false;
    job.turnStartedAt = now();
    if (wasWaiting) appendLog({ event: "turn_start", job: job.id, key: job.key, session: job.session });
    job.activity = { at: now(), open: job.activity?.open ?? null };
  }

  function clearTurnWaiting(job: any) {
    job.waitingFirstFrame = false;
    job.turnWaitingAt = null;
  }

  return {
    sessionFileFor,
    fallbackActivityAt,
    progress,
    checkStall,
    roundStartedAt,
    checkLoopHealth,
    parkLoopRound,
    budgetOf,
    checkBudget,
    armStallTimer,
    disarmStallTimer,
    startProgress,
    clearProgress,
    markTurnWaiting,
    markTurnStarted,
    clearTurnWaiting,
  };
}