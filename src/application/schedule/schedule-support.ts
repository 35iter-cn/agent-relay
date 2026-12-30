import type { PromptRepositoryPort } from "../contracts/persistence.ts";
import type { JobRecord, SeenStore } from "../contracts/runtime.ts";
import { kindOf } from "../../domain/jobs/model.ts";
import { formatSlackTs } from "../../domain/shared/time.ts";

export class ScheduleSupport {
  constructor(
    private readonly deps: {
      prompts: PromptRepositoryPort;
      seen: SeenStore;
      clock: { now: () => number };
    },
  ) {}

  pruneSeen = (): void => {
    this.deps.seen.prune();
  };

  isScheduled = (job: JobRecord): boolean => kindOf(job) === "scheduled";

  scheduledBrief = (job: JobRecord): string => {
    const file = String(job.inbound?.promptFile ?? "").trim();
    if (file) {
      try {
        const text = this.deps.prompts.readPromptText(file);
        if (text) return text;
      } catch {}
    }
    return String(job.inbound?.text ?? "").trim();
  };

  scheduledFields = (job: JobRecord): Record<string, string> => ({
    task_kind: kindOf(job),
    schedule_name: String(job.inbound?.name ?? "").trim(),
    schedule_at: String(job.dueAt ?? "").trim(),
    schedule_late_seconds:
      Number(job.lateMs) > 0 ? String(Math.round(Number(job.lateMs) / 1000)) : "",
    schedule_ts: formatSlackTs(this.deps.clock.now()),
  });

  isScheduledLike = (job: JobRecord): boolean => this.isScheduled(job) || kindOf(job) === "wake";
}
