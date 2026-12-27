import { log } from "../shared/log.ts";
import { parseAt } from "../../domain/shared/time.ts";
import {
  DELIVERY_RETRY_INTERVAL_MS,
  DELIVERY_RETRY_WINDOW_MS,
  MEDIA_RETRY_INTERVAL_MS,
  MEDIA_RETRY_WINDOW_MS,
  deliveryError,
  isRetryable,
  planParts,
} from "../../domain/jobs/delivery.ts";
import type { MediaPayload } from "../../domain/jobs/types.ts";
import { messageText, replyText } from "../../domain/replies.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import type { JobRecord } from "../contracts/runtime.ts";
import type { ReplyTarget } from "../contracts/messaging.ts";
import type { DeliveryDeps } from "../contracts/delivery.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { Job } from "../../domain/jobs/entity.ts";

const MAX_DELIVERY_ATTEMPTS = 3;

export class DeliveryRetry {
  constructor(
    private readonly deps: DeliveryDeps,
    private readonly hooks: {
      mediaFor: (job: { answer?: string | null }) => MediaPayload | null;
      sendContext: (job: JobRecord) => ReplyTarget;
    },
  ) {}

  uncertainPartOf = (job: JobRecord): number | null => {
    const uncertain = (job.parts ?? []).filter((part) => part.uncertainSince);
    return uncertain.length ? Math.max(...uncertain.map((part) => part.i)) : null;
  };

  missingParts = (job: JobRecord): string[] => {
    if (job.answer == null) return [];
    const media = this.hooks.mediaFor(job);
    const steps = planParts({
      answer: media ? media.text : job.answer,
      parts: job.parts ?? [],
      chunkLimit: this.deps.platform.adapter.chunkLimit,
      canEdit: true,
      media,
    });
    const kinds = new Set<string>();
    for (const step of steps) {
      if (step.action === "skip") continue;
      kinds.add(step.kind === "media" ? "media" : "text");
    }
    return [...kinds];
  };

  retryPolicy = (job: JobRecord) => {
    const missing = this.missingParts(job);
    const mediaOnly = missing.length === 1 && missing[0] === "media";
    return mediaOnly
      ? { windowMs: MEDIA_RETRY_WINDOW_MS, intervalMs: MEDIA_RETRY_INTERVAL_MS }
      : { windowMs: DELIVERY_RETRY_WINDOW_MS, intervalMs: DELIVERY_RETRY_INTERVAL_MS };
  };

  deliveryRetryWindowLeft = (job: JobRecord): number => {
    const firstFailedAt = parseAt(job.deliveryFailedAt);
    if (firstFailedAt == null) return 0;
    return this.retryPolicy(job).windowMs - (this.deps.clock.now() - firstFailedAt);
  };

  postUndelivered = async (job: JobRecord): Promise<"thread" | "system" | "none"> => {
    const { adapter, notices, botIdOfJob } = this.deps.platform;
    const { now } = this.deps.clock;
    const { jobs } = this.deps.stores;
    const at = now();
    const text = replyText("E4001", at);
    try {
      const sent = await adapter.reply(this.hooks.sendContext(job), text);
      if (!sent?.messageId)
        throw deliveryError("reply returned no messageId", { code: "no-message-id" });
      new Job(job).markCode("E4001");
      jobs.save(job);
      return "thread";
    } catch (error) {
      log("warn", "e4001-thread", errorMessage(error));
      try {
        await notices.emit({
          head: messageText("E4001", at),
          group: SYSTEM_GROUP,
          botId: botIdOfJob(job),
          at,
        });
        new Job(job).markCode("E4001");
        jobs.save(job);
        return "system";
      } catch (noticeError) {
        log("warn", "e4001-system", errorMessage(noticeError));
        new Job(job).markCode("E4001");
        jobs.save(job);
        return "none";
      }
    }
  };

  deliveryScope = (job: JobRecord): string => {
    const missing = this.missingParts(job);
    if (missing.includes("media") && missing.includes("text")) return "both";
    return missing[0] ?? "text";
  };

  announceUndelivered = async (job: JobRecord): Promise<void> => {
    const { appendLog } = this.deps.platform;
    const missing = this.missingParts(job);
    if (!missing.length) {
      appendLog({
        event: "delivery-gave-up",
        code: "E4001",
        job: job.id,
        key: job.key,
        scope: "none",
        landed: "none",
        note: "nothing-missing",
      });
      return;
    }
    const landed = await this.postUndelivered(job);
    appendLog({
      event: "delivery-gave-up",
      code: "E4001",
      job: job.id,
      key: job.key,
      scope: this.deliveryScope(job),
      landed,
      error: job.deliveryError ?? null,
    });
  };

  replyNow = async (job: JobRecord, text: string): Promise<string | null> => {
    const { adapter } = this.deps.platform;
    const { deliveryBackoff } = this.deps.ops;
    let failure: unknown = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        const sent = await adapter.reply(this.hooks.sendContext(job), text);
        return sent?.messageId ? String(sent.messageId) : null;
      } catch (error) {
        failure = error;
        if (!isRetryable(error)) break;
        if (attempt < MAX_DELIVERY_ATTEMPTS) {
          const wait = Promise.withResolvers<void>();
          this.deps.clock.timers.setTimeout(
            wait.resolve,
            deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0,
          );
          await wait.promise;
        }
      }
    }
    throw failure;
  };
}
