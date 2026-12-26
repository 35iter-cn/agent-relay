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

const MAX_DELIVERY_ATTEMPTS = 3;

export function createDeliveryRetry(
  deps: DeliveryDeps,
  hooks: {
    mediaFor: (job: { answer?: string | null }) => MediaPayload | null;
    sendContext: (job: JobRecord) => ReplyTarget;
  },
) {
  const { adapter, notices, log, now, botIdOfJob, appendLog, deliveryBackoff, jobs } = deps;
  const { mediaFor, sendContext } = hooks;

  function uncertainPartOf(job: JobRecord): number | null {
    const uncertain = (job.parts ?? []).filter((part) => part.uncertainSince);
    return uncertain.length ? Math.max(...uncertain.map((part) => part.i)) : null;
  }

  // What is still missing: the reply body, its attachments, or both. Read from the same
  // plan the delivery runs, so the notice can never disagree with the attempt.
  function missingParts(job: JobRecord): string[] {
    if (job.answer == null) return [];
    const media = mediaFor(job);
    // The same input deliverParts uses: with an attachment the text is the stripped body,
    // otherwise the chunk hashes would never match and every part would look missing.
    const steps = planParts({
      answer: media ? media.text : job.answer,
      parts: job.parts ?? [],
      chunkLimit: adapter.chunkLimit,
      canEdit: true,
      media,
    });
    const kinds = new Set<string>();
    for (const step of steps) {
      if (step.action === "skip") continue;
      kinds.add(step.kind === "media" ? "media" : "text");
    }
    return [...kinds];
  }

  // An attachment that fails is an upload that failed, not a connection that blipped: give
  // it a longer, slower window than the body, which is cheap to re-send.
  function retryPolicy(job: JobRecord) {
    const missing = missingParts(job);
    const mediaOnly = missing.length === 1 && missing[0] === "media";
    return mediaOnly
      ? { windowMs: MEDIA_RETRY_WINDOW_MS, intervalMs: MEDIA_RETRY_INTERVAL_MS }
      : { windowMs: DELIVERY_RETRY_WINDOW_MS, intervalMs: DELIVERY_RETRY_INTERVAL_MS };
  }

  function deliveryRetryWindowLeft(job: JobRecord): number {
    const firstFailedAt = Date.parse(job.deliveryFailedAt ?? "");
    if (!Number.isFinite(firstFailedAt)) return 0;
    return retryPolicy(job).windowMs - (now() - firstFailedAt);
  }

  // E4001 goes into the conversation first; only a thread that cannot be reached
  // at all falls back to the system group.
  async function postUndelivered(job: JobRecord): Promise<"thread" | "system" | "none"> {
    const at = now();
    const text = replyText("E4001", at);
    try {
      const sent = await adapter.reply(sendContext(job), text);
      if (!sent?.messageId)
        throw deliveryError("reply returned no messageId", { code: "no-message-id" });
      job.code = "E4001";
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
        job.code = "E4001";
        jobs.save(job);
        return "system";
      } catch (noticeError) {
        log("warn", "e4001-system", errorMessage(noticeError));
        job.code = "E4001";
        jobs.save(job);
        return "none";
      }
    }
  }

  function deliveryScope(job: JobRecord): string {
    const missing = missingParts(job);
    if (missing.includes("media") && missing.includes("text")) return "both";
    return missing[0] ?? "text";
  }

  async function announceUndelivered(job: JobRecord): Promise<void> {
    const missing = missingParts(job);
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
    const landed = await postUndelivered(job);
    appendLog({
      event: "delivery-gave-up",
      code: "E4001",
      job: job.id,
      key: job.key,
      scope: deliveryScope(job),
      landed,
      error: job.deliveryError ?? null,
    });
  }

  async function replyNow(job: JobRecord, text: string): Promise<void> {
    let failure: unknown = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        await adapter.reply(sendContext(job), text);
        return;
      } catch (error) {
        failure = error;
        if (!isRetryable(error)) break;
        if (attempt < MAX_DELIVERY_ATTEMPTS) {
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0,
            ),
          );
        }
      }
    }
    throw failure;
  }

  return {
    uncertainPartOf,
    missingParts,
    retryPolicy,
    deliveryRetryWindowLeft,
    postUndelivered,
    deliveryScope,
    announceUndelivered,
    replyNow,
  };
}
