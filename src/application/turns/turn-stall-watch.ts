import { parseAt } from "../../domain/shared/time.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type { JobCallback, JobRecord, JobStore } from "../contracts/runtime.ts";
import type { Notice } from "../../domain/notices/types.ts";
import type { Log } from "../contracts/config.ts";
import { messageText } from "../../domain/replies.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { TOOL_GRACE_MS, declaredTimeoutMs } from "../shared/worker-signals.ts";
import { identifierLine } from "../shared/job-labels.ts";
import type { TurnActivity } from "./turn-activity.ts";

export interface StallWatchDeps {
  activity: TurnActivity;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  notices: NoticePort;
  now: () => number;
  timings: Record<string, number>;
}

export class StallWatch {
  constructor(private readonly deps: StallWatchDeps) {}

  async checkStall(job: JobRecord): Promise<Notice | null> {
    const {
      activity: activityReader,
      timings,
      now,
      isoNow,
      appendLog,
      notices,
      log,
      botIdOfJob,
    } = this.deps;
    if (job.status !== "running" || job.stallNotifiedAt) return null;
    const activity = activityReader.progress(job, job.key);
    if (job.waitingFirstFrame && activity.kind === "fallback") {
      const waitingAt =
        Number(job.turnWaitingAt) ||
        Number(job.lease?.startedAt) ||
        (parseAt(job.createdAt) ?? Number.NaN);
      const silenceMs = now() - waitingAt;
      if (!Number.isFinite(silenceMs) || silenceMs < timings.firstFrameMs) return null;
      job.stallNotifiedAt = isoNow();
      job.stallSilenceMs = silenceMs;
      job.stallReason = "first_frame";
      job.stallTool = null;
      job.stallRunningMs = null;
      job.lastActivityAt = isoAt(waitingAt);
      this.deps.jobs.save(job);
      appendLog({
        event: "stall",
        job: job.id,
        key: job.key,
        session: job.session,
        silenceMs,
        reason: job.stallReason,
        pid: job.lease?.pid ?? null,
      });
      try {
        const noticedAt = now();
        return await notices.emit({
          head: messageText("N3001", noticedAt),
          text: identifierLine(job),
          group: SYSTEM_GROUP,
          botId: botIdOfJob(job),
          at: noticedAt,
        });
      } catch (error) {
        log("error", "stall-notify", errorMessage(error));
        return null;
      }
    }
    const { kind, at, tool } = activity;
    const silenceMs = now() - at;
    if (!Number.isFinite(silenceMs)) return null;
    const declared = declaredTimeoutMs(tool);
    if (declared !== null && silenceMs < declared + TOOL_GRACE_MS) return null;
    if (silenceMs < (kind === "tool" ? timings.toolStallMs : timings.stallMs)) return null;
    job.stallNotifiedAt = isoNow();
    job.stallSilenceMs = silenceMs;
    job.stallReason = kind === "tool" ? "tool" : kind === "entry" ? "silent" : "fallback";
    job.stallTool = tool?.name ?? null;
    job.stallRunningMs = kind === "tool" ? silenceMs : null;
    job.lastActivityAt = isoAt(at);
    this.deps.jobs.save(job);
    appendLog({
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
      const noticedAt = now();
      return await notices.emit({
        head: messageText("N3001", noticedAt),
        text: identifierLine(job),
        group: SYSTEM_GROUP,
        botId: botIdOfJob(job),
        at: noticedAt,
      });
    } catch (error) {
      log("error", "stall-notify", errorMessage(error));
      return null;
    }
  }
}
