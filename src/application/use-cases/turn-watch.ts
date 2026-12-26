import type { NoticeService } from "./notice-emit.ts";
import type { FileStatPort, WorkerSignalPort } from "../contracts/worker-signals.ts";
import type {
  ConversationStore,
  JobCallback,
  JobRecord,
  ProgressPromises,
  StallTimerMap,
  ToolActivity,
} from "../contracts/runtime.ts";
import type { Notice } from "../../domain/notices/types.ts";
import type { ProgressMark } from "../contracts/messaging.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import { ctxOf, kindOf } from "../../domain/jobs/model.ts";
import { messageText } from "../../domain/replies.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export interface WatchDeps {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  convs: ConversationStore;
  files: FileStatPort;
  identifierLine: JobCallback;
  isoNow: () => string;
  log: Log;
  notices: NoticeService;
  now: () => number;
  progressPromises: ProgressPromises;
  signals: WorkerSignalPort;
  stallTimers: StallTimerMap;
  terminate: (key: string, code: string, job: JobRecord) => Promise<unknown>;
  timings: Record<string, number>;
}

export class TurnWatch {
  constructor(private readonly deps: WatchDeps) {}

  sessionFileFor(key: string): string | null {
    const file = this.deps.convs.get(key)?.harnessSessionFile ?? null;
    return file || null;
  }

  fallbackActivityAt(job: JobRecord, key: string): number {
    const file = this.sessionFileFor(key);
    if (file) {
      try {
        return this.deps.files.mtimeMs(file);
      } catch {}
    }
    return job.lease?.startedAt ?? Date.parse(job.createdAt);
  }

  progress(job: JobRecord, key: string): { kind: string; at: number; tool: ToolActivity | null } {
    const activity = job.activity;
    if (activity && Number.isFinite(activity.at)) {
      return activity.open
        ? { kind: "tool", at: activity.at, tool: activity.open }
        : { kind: "entry", at: activity.at, tool: null };
    }
    const signal = this.deps.signals.readSessionSignal(this.sessionFileFor(key)!);
    if (signal.ok) {
      if (signal.open && Number.isFinite(signal.open.startedAt))
        return { kind: "tool", at: Number(signal.open.startedAt), tool: signal.open };
      if (Number.isFinite(signal.lastEntryAt))
        return { kind: "entry", at: Number(signal.lastEntryAt), tool: null };
    }
    return { kind: "fallback", at: this.fallbackActivityAt(job, key), tool: null };
  }

  async checkStall(job: JobRecord): Promise<Notice | null> {
    if (job.status !== "running" || job.stallNotifiedAt) return null;
    const activity = this.progress(job, job.key);
    // Before first content frame: firstFrameMs applies only when there is no real
    // tool/entry activity yet (session-file or event). Pi e2e / RPC still stall on tools.
    if (job.waitingFirstFrame && activity.kind === "fallback") {
      const waitingAt =
        Number(job.turnWaitingAt) || Number(job.lease?.startedAt) || Date.parse(job.createdAt);
      const silenceMs = this.deps.now() - waitingAt;
      if (!Number.isFinite(silenceMs) || silenceMs < this.deps.timings.firstFrameMs) return null;
      job.stallNotifiedAt = this.deps.isoNow();
      job.stallSilenceMs = silenceMs;
      job.stallReason = "first_frame";
      job.stallTool = null;
      job.stallRunningMs = null;
      job.lastActivityAt = isoAt(waitingAt);
      this.deps.appendLog({
        event: "stall",
        job: job.id,
        key: job.key,
        session: job.session,
        silenceMs,
        reason: job.stallReason,
        pid: job.lease?.pid ?? null,
      });
      try {
        const noticedAt = this.deps.now();
        return await this.deps.notices.emit({
          head: messageText("N3001", noticedAt),
          text: this.deps.identifierLine(job),
          group: SYSTEM_GROUP,
          botId: this.deps.botIdOfJob(job),
          at: noticedAt,
        });
      } catch (error) {
        this.deps.log("error", "stall-notify", errorMessage(error));
        return null;
      }
    }
    const { kind, at, tool } = activity;
    const silenceMs = this.deps.now() - at;
    if (!Number.isFinite(silenceMs)) return null;
    const declared = this.deps.signals.declaredTimeoutMs(tool);
    if (declared !== null && silenceMs < declared + this.deps.signals.toolGraceMs) return null;
    if (silenceMs < (kind === "tool" ? this.deps.timings.toolStallMs : this.deps.timings.stallMs))
      return null;
    job.stallNotifiedAt = this.deps.isoNow();
    job.stallSilenceMs = silenceMs;
    job.stallReason = kind === "tool" ? "tool" : kind === "entry" ? "silent" : "fallback";
    job.stallTool = tool?.name ?? null;
    job.stallRunningMs = kind === "tool" ? silenceMs : null;
    job.lastActivityAt = isoAt(at);
    this.deps.appendLog({
      event: "stall",
      job: job.id,
      key: job.key,
      session: job.session,
      silenceMs,
      reason: job.stallReason,
      tool: job.stallTool,
      callIds: tool?.callIds ?? [],
      runningMs: job.stallRunningMs,
      pid: job.lease?.pid ?? null,
    });
    try {
      const noticedAt = this.deps.now();
      const notice = await this.deps.notices.emit({
        head: messageText("N3001", noticedAt),
        text: this.deps.identifierLine(job),
        group: SYSTEM_GROUP,
        botId: this.deps.botIdOfJob(job),
        at: noticedAt,
      });
      return notice;
    } catch (error) {
      this.deps.log("error", "stall-notify", errorMessage(error));
      return null;
    }
  }

  roundStartedAt(job: JobRecord): number {
    return job.lease?.startedAt ?? job.startedAt ?? Date.parse(job.createdAt);
  }

  async checkLoopHealth(job: JobRecord): Promise<string | null> {
    if (kindOf(job) !== "loop" || job.status !== "running") return null;
    const elapsed = this.deps.now() - this.roundStartedAt(job);
    if (!Number.isFinite(elapsed)) return null;
    if (this.deps.timings.loopParkMs > 0 && elapsed >= this.deps.timings.loopParkMs)
      return this.parkLoopRound(job, elapsed);
    if (!(this.deps.timings.loopNoticeMs > 0) || elapsed < this.deps.timings.loopNoticeMs)
      return null;
    const count = Number(job.loopNoticeCount ?? 0);
    if (count > this.deps.timings.loopNoticeMax) return null;
    const lastAt = Date.parse(job.loopNoticeAt ?? "");
    if (
      count > 0 &&
      (!Number.isFinite(lastAt) || this.deps.now() - lastAt < this.deps.timings.loopRenoticeMs)
    )
      return null;
    job.loopNoticeCount = count + 1;
    job.loopNoticeAt = this.deps.isoNow();
    this.deps.appendLog({
      event: "loop-running-notice",
      job: job.id,
      key: job.key,
      session: job.session,
      elapsedMs: elapsed,
      count: job.loopNoticeCount,
    });
    try {
      const noticedAt = this.deps.now();
      await this.deps.notices.emit({
        head: messageText("N3002", noticedAt),
        text: this.deps.identifierLine(job),
        group: SYSTEM_GROUP,
        botId: this.deps.botIdOfJob(job),
        at: noticedAt,
      });
    } catch (error) {
      this.deps.log("error", "loop-running-notice", errorMessage(error));
      return null;
    }
    return "noticed";
  }

  async parkLoopRound(job: JobRecord, elapsed: number): Promise<string | null> {
    if (job.loopParkedAt) return null;
    const { at: lastAt } = this.progress(job, job.key);
    const billedMinutes = Math.max(0, Math.round((lastAt - this.roundStartedAt(job)) / 60_000));
    job.loopParkedAt = this.deps.isoNow();
    job.parkedRoundMinutes = billedMinutes;
    job.cutoffAt = isoAt(lastAt);
    this.deps.appendLog({
      event: "loop-parked",
      job: job.id,
      key: job.key,
      session: job.session,
      elapsedMs: elapsed,
      minutes: billedMinutes,
    });
    await this.deps.terminate(job.key, "E5002", job);
    return "parked";
  }

  armStallTimer(job: JobRecord, key: string): void {
    const timer = setInterval(() => {
      this.checkStall(job)
        .then(() => this.checkLoopHealth(job))
        .catch((error) => this.deps.log("warn", "stall", errorMessage(error)));
    }, this.deps.timings.checkMs);
    timer.unref?.();
    this.deps.stallTimers.set(key, timer);
  }

  disarmStallTimer(key: string): void {
    clearInterval(this.deps.stallTimers.get(key));
    this.deps.stallTimers.delete(key);
  }

  startProgress(job: JobRecord): Promise<unknown> {
    const existing = this.deps.progressPromises.get(job.id);
    if (existing) return existing;
    const progressPromise: Promise<unknown> = Promise.resolve(
      this.deps.adapter.onProgress(ctxOf(job)),
    )
      .then((progress: ProgressMark | null) => {
        if (!progress) return null;
        job.progress = progress;
        job.updatedAt = this.deps.isoNow();
        return progress;
      })
      .catch((error) => {
        this.deps.log("warn", "progress", errorMessage(error));
        return null;
      });
    this.deps.progressPromises.set(job.id, progressPromise);
    void progressPromise;
    return progressPromise;
  }

  /** A fast turn can finish before `onProgress` resolves; wait for it before removing. */
  async clearProgress(job: JobRecord): Promise<void> {
    const pending = this.deps.progressPromises.get(job.id);
    if (pending) await pending.catch(() => null);
    this.deps.progressPromises.delete(job.id);
    try {
      await this.deps.adapter.onProgressDone(ctxOf(job));
    } catch (error) {
      this.deps.log("warn", "progress-done", errorMessage(error));
    }
    job.progress = null;
  }

  /** Waiting for the first content frame. The reaction is already set at accept; this only gates stall. */
  markTurnWaiting(job: JobRecord): void {
    job.waitingFirstFrame = true;
    job.turnWaitingAt = this.deps.now();
    this.deps.appendLog({ event: "turn_waiting", job: job.id, key: job.key, session: job.session });
  }

  /** Turn started: only updates activity. The reaction is set at accept and removed at settle. */
  async markTurnStarted(job: JobRecord): Promise<void> {
    const wasWaiting = Boolean(job.waitingFirstFrame);
    job.waitingFirstFrame = false;
    job.turnStartedAt = this.deps.now();
    if (wasWaiting)
      this.deps.appendLog({ event: "turn_start", job: job.id, key: job.key, session: job.session });
    job.activity = { at: this.deps.now(), open: job.activity?.open ?? null };
  }

  clearTurnWaiting(job: JobRecord): void {
    job.waitingFirstFrame = false;
    job.turnWaitingAt = null;
  }
}
