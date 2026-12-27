import { parseAt } from "../../domain/shared/time.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type { JobCallback, JobRecord, JobStore } from "../contracts/runtime.ts";
import type { Log } from "../contracts/config.ts";
import { kindOf } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { messageText } from "../../domain/replies.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { identifierLine, roundStartedAt } from "../shared/job-labels.ts";
import type { TurnActivity } from "./turn-activity.ts";

export interface LoopHealthDeps {
  activity: TurnActivity;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  notices: NoticePort;
  now: () => number;
  terminate: (key: string, code: string, job: JobRecord) => Promise<unknown>;
  timings: Record<string, number>;
}

export class LoopHealth {
  constructor(private readonly deps: LoopHealthDeps) {}

  async checkLoopHealth(passed: JobRecord): Promise<string | null> {
    const { timings, now, isoNow, appendLog, notices, log, botIdOfJob } = this.deps;
    const job = this.deps.jobs.get(String(passed.id)) ?? passed;
    if (kindOf(job) !== "loop" || job.status !== "running") return null;
    const elapsed = now() - roundStartedAt(job);
    if (!Number.isFinite(elapsed)) return null;
    if (timings.loopParkMs > 0 && elapsed >= timings.loopParkMs)
      return this.parkLoopRound(job, elapsed);
    if (!(timings.loopNoticeMs > 0) || elapsed < timings.loopNoticeMs) return null;
    const count = Number(job.loopNoticeCount ?? 0);
    if (count > timings.loopNoticeMax) return null;
    const lastAt = parseAt(job.loopNoticeAt);
    if (count > 0 && (lastAt == null || now() - lastAt < timings.loopRenoticeMs)) return null;
    new Job(job).recordLoopNotice({ at: isoNow(), count: count + 1 });
    this.deps.jobs.save(job);
    appendLog({
      event: "loop-running-notice",
      job: job.id,
      key: job.key,
      session: job.session,
      elapsedMs: elapsed,
      count: job.loopNoticeCount,
    });
    try {
      const noticedAt = now();
      await notices.emit({
        head: messageText("N3002", noticedAt),
        text: identifierLine(job),
        group: SYSTEM_GROUP,
        botId: botIdOfJob(job),
        at: noticedAt,
      });
    } catch (error) {
      log("error", "loop-running-notice", errorMessage(error));
      return null;
    }
    return "noticed";
  }

  async parkLoopRound(passed: JobRecord, elapsed: number): Promise<string | null> {
    const { activity, isoNow, appendLog, terminate } = this.deps;
    const job = this.deps.jobs.get(String(passed.id)) ?? passed;
    if (job.loopParkedAt) return null;
    const { at: lastAt } = activity.progress(job, job.key);
    const billedMinutes = Math.max(0, Math.round((lastAt - roundStartedAt(job)) / 60_000));
    new Job(job).parkLoop({
      at: isoNow(),
      parkedMinutes: billedMinutes,
      cutoffAt: isoAt(lastAt),
    });
    this.deps.jobs.save(job);
    appendLog({
      event: "loop-parked",
      job: job.id,
      key: job.key,
      session: job.session,
      elapsedMs: elapsed,
      minutes: billedMinutes,
    });
    await terminate(job.key, "E5002", job);
    return "parked";
  }
}
