import type { NoticePort } from "../contracts/notice.ts";
import type { DeliveryDeps } from "../contracts/delivery.ts";
import type {
  DeliverySegment,
  JobRecord,
  RoundState,
  TurnRunRecord,
} from "../contracts/runtime.ts";
import { deliveryError, hashOf, isRetryable, planParts } from "../../domain/jobs/delivery.ts";
import { mediaHash } from "../../domain/jobs/media.ts";
import { roundTitle } from "../../domain/loops/round.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { LOOP_GROUP } from "../shared/consts.ts";
import { isAnswerSegment, isQuietAnswer, isQuietBody } from "./delivery-rules.ts";
import { createDeliveryControls } from "./delivery-controls.ts";
import { createDeliveryRetry } from "./delivery-retry.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const MAX_DELIVERY_ATTEMPTS = 3;

export type { DeliveryDeps } from "../contracts/delivery.ts";

function createDeliveryImpl(deps: DeliveryDeps) {
  const {
    loops,
    mediaPort,
    adapter,
    notices,
    log,
    appendLog,
    isoNow,
    now,
    lastDeliveredText,
    deliveryBackoff,
    botIdOfJob,
    clearProgress,
    keyIsBusy,
    jobs,
    convs,
  } = deps;

  async function replyToJob(job: JobRecord | null, text: string) {
    if (!job) return false;
    try {
      await adapter.reply(sendContext(job), text);
      return true;
    } catch (error) {
      log("error", "action-reply", errorMessage(error));
      return false;
    }
  }

  const {
    redeliver,
    dropQueued,
    notRunningText,
    describeDeliveryFailure,
    mediaFor,
    conversationTarget,
    deliveryTarget,
    sendContext,
  } = createDeliveryControls(deps, { deliver: (job) => deliver(job) });

  async function deliverParts(job: JobRecord) {
    const media = mediaFor(job);
    if (job.answer == null && !media) return;
    const plan = planParts({
      answer: media ? media.text : (job.answer ?? ""),
      parts: job.parts,
      chunkLimit: adapter.chunkLimit,
      canEdit: true,
      media,
    });
    for (const step of plan) {
      if (step.action === "skip") continue;
      // Before another part touches the platform, the state that decided it is on disk — and
      // after the previous part was recorded, that record is on disk too.
      try {
        if (step.action === "locate-or-send") {
          const located = await adapter.locateReply(sendContext(job), {
            text: step.text,
            since: step.since,
          });
          if (located) {
            job.parts = [
              ...job.parts.filter((part) => part.i !== step.i),
              {
                i: step.i,
                messageId: String(located),
                hash: hashOf(step.text),
                sentAt: isoNow(),
                located: true,
              },
            ];
            job.updatedAt = isoNow();
            jobs.save(job);
            jobs.save(job);
            appendLog({
              event: "delivery-located",
              job: job.id,
              key: job.key,
              part: step.i,
              messageId: String(located),
            });
            continue;
          }
          appendLog({ event: "delivery-locate-missed", job: job.id, key: job.key, part: step.i });
        }
        if (step.kind === "media") {
          const posted = await adapter.postMedia(sendContext(job), step.files);
          job.parts = [
            ...job.parts.filter((part) => part.i !== step.i),
            { i: step.i, kind: "media", messageId: null, hash: step.hash, sentAt: isoNow() },
          ];
          jobs.save(job);
          if (posted?.degraded) {
            // The adapter already put the note in the thread; the log names what was lost.
            job.code = "E4001";
            appendLog({
              event: "delivery-degraded",
              code: "E4001",
              job: job.id,
              key: job.key,
              scope: "media",
              landed: "thread",
            });
          }
        } else if (step.action === "edit") {
          const ok = await adapter.edit(sendContext(job), step.messageId ?? null, step.text ?? "");
          if (!ok) {
            log("warn", "edit-skip", job.id, step.i);
            continue;
          }
          job.parts = [
            ...job.parts.filter((part) => part.i !== step.i),
            {
              i: step.i,
              messageId: step.messageId ?? null,
              hash: hashOf(step.text),
              sentAt: isoNow(),
            },
          ];
          jobs.save(job);
        } else {
          const sent = await adapter.reply(sendContext(job), step.text ?? "");
          if (!sent?.messageId)
            throw deliveryError("reply returned no messageId", { code: "no-message-id" });
          job.parts = [
            ...job.parts.filter((part) => part.i !== step.i),
            {
              i: step.i,
              messageId: String(sent.messageId),
              hash: hashOf(step.text),
              sentAt: isoNow(),
            },
          ];
          jobs.save(job);
        }
        job.updatedAt = isoNow();
        jobs.save(job);
      } catch (error) {
        job.parts = [
          ...job.parts.filter((part) => part.i !== step.i),
          {
            i: step.i,
            messageId: null,
            hash: hashOf(step.text ?? ""),
            sentAt: isoNow(),
            uncertainSince: job.parts.find((part) => part.i === step.i)?.uncertainSince ?? now(),
          },
        ];
        jobs.save(job);
        log("error", "reply", errorMessage(error));
        throw error;
      }
    }
    return true;
  }

  async function deliver(job: JobRecord): Promise<string> {
    let failure: unknown = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        await deliverParts(job);
        failure = null;
        if (attempt > 1)
          appendLog({
            event: "delivery-retried",
            job: job.id,
            key: job.key,
            attempts: attempt - 1,
          });
        break;
      } catch (error) {
        failure = error;
        job.deliveryAttempts = (job.deliveryAttempts ?? 0) + 1;
        job.deliveryFailedAt = job.deliveryFailedAt ?? isoNow();
        job.deliveryError = describeDeliveryFailure(error);
        jobs.save(job);
        appendLog({
          event: "delivery-failed",
          code: "E4001",
          job: job.id,
          key: job.key,
          attempt,
          part: uncertainPartOf(job),
          scope: deliveryScope(job),
          retryable: isRetryable(error),
          error: errorMessage(error),
        });
        if (!isRetryable(error)) break;
        if (attempt < MAX_DELIVERY_ATTEMPTS)
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0,
            ),
          );
      }
    }
    const failed = Boolean(failure);
    if (!failed) {
      job.deliveryAttempts = 0;
      job.deliveryFailedAt = undefined;
      job.deliveryError = undefined;
      job.deliveryRetryAt = undefined;
      jobs.save(job);
    }
    await clearProgress(job);
    if (failed && job.status === "answered") {
      const windowLeft = deliveryRetryWindowLeft(job);
      if (isRetryable(failure) && windowLeft > 0) {
        job.status = "retrying";
        job.deliveryRetryAt = isoAt(now() + Math.min(retryPolicy(job).intervalMs, windowLeft));
        appendLog({
          event: "delivery-retry-scheduled",
          job: job.id,
          key: job.key,
          at: job.deliveryRetryAt,
        });
      } else {
        job.status = "failed";
        job.error = "reply-failed";
        await announceUndelivered(job);
      }
    } else if (!failed && job.status === "answered") {
      job.status = "done";
      job.answer = undefined;
    }
    job.updatedAt = isoNow();
    jobs.save(job);
    return job.status;
  }

  const {
    uncertainPartOf,
    missingParts,
    retryPolicy,
    deliveryRetryWindowLeft,
    postUndelivered,
    deliveryScope,
    announceUndelivered,
    replyNow,
  } = createDeliveryRetry(deps, { mediaFor, sendContext });

  async function sendAnswerSegment(job: JobRecord, segment: DeliverySegment, run: TurnRunRecord) {
    const media = mediaFor({ answer: segment.text });
    const plan = planParts({
      answer: media ? media.text : segment.text,
      parts: [],
      chunkLimit: adapter.chunkLimit,
      canEdit: false,
      media,
    });
    try {
      let sent = 0;
      // The answer goes to the platform before the job records it (that is today's order);
      // whatever state the turn already decided on is on disk before the first frame.
      for (const step of plan) {
        if (step.action === "skip") continue;
        if (step.kind === "media") await adapter.postMedia(sendContext(job), step.files);
        else await replyNow(job, step.text ?? "");
        sent += 1;
      }
      appendLog({
        event: "answer-sent",
        job: job.id,
        key: job.key,
        index: segment.index,
        chars: segment.text.length,
        parts: sent,
      });
      lastDeliveredText.set(job.key, segment.text);
    } catch (error) {
      run.undelivered.push(segment.text);
      appendLog({
        event: "answer-failed",
        job: job.id,
        key: job.key,
        index: segment.index,
        error: errorMessage(error),
      });
    }
  }

  async function deliverRoundMessage(
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
    roundState: RoundState,
  ) {
    const media = mediaPort.extractMedia(segment.text);
    const text = media.text.trim();
    const files = media.files;
    if (isQuietBody(text) && !files.length) {
      appendLog({
        event: "answer-quiet",
        job: job.id,
        key: job.key,
        index: segment.index,
        chars: text.length,
      });
      return;
    }
    if (roundState.posted) {
      const ctx = {
        key: job.key,
        channel: roundState.channel,
        replyTo: roundState.messageId,
        botId: botIdOfJob(job),
      };
      try {
        const sent = await adapter.reply(ctx, text);
        roundState.sent = true;
        if (files.length) await adapter.postMedia(ctx, files);
        job.parts = [
          ...(job.parts ?? []),
          {
            i: (job.parts ?? []).length,
            messageId: sent?.messageId ?? null,
            hash: hashOf(text),
            sentAt: isoNow(),
          },
        ];
        appendLog({
          event: "answer-sent",
          job: job.id,
          key: job.key,
          index: segment.index,
          chars: text.length,
          parts: 1,
        });
      } catch (error) {
        run.undelivered.push(segment.text);
        appendLog({
          event: "answer-failed",
          job: job.id,
          key: job.key,
          index: segment.index,
          error: errorMessage(error),
        });
      }
      return;
    }
    const loop = roundState.loop;
    let notice: Awaited<ReturnType<NoticePort["emit"]>> | null = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        notice = await notices.emit({
          head: roundTitle(
            loop ? { id: loop.id, title: loop.title ?? null } : { id: "", title: null },
            loop?.round ?? 0,
          ),
          text,
          group: LOOP_GROUP,
          botId: botIdOfJob(job),
        });
        break;
      } catch (error) {
        log("warn", "round-deliver", `attempt=${attempt}`, errorMessage(error));
        job.deliveryAttempts = attempt;
        job.deliveryFailedAt = isoNow();
        if (attempt < MAX_DELIVERY_ATTEMPTS)
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0,
            ),
          );
      }
    }
    if (!notice) {
      run.undelivered.push(segment.text);
      appendLog({
        event: "answer-failed",
        job: job.id,
        key: job.key,
        index: segment.index,
        error: "notice-failed",
      });
      return;
    }
    roundState.posted = true;
    roundState.sent = true;
    roundState.messageId = notice.messageId ? String(notice.messageId) : null;
    roundState.channel = notice.channel ? String(notice.channel) : null;
    job.noticeId = notice.id;
    job.parts = [
      { i: 0, messageId: notice.messageId ?? null, hash: hashOf(text), sentAt: isoNow() },
    ];
    const entry = convs.get(job.key);
    if (entry) {
      if (notice.messageId) entry.messageId = String(notice.messageId);
      if (notice.channel) entry.channel = String(notice.channel);
      convs.save(entry);
    }
    if (notice.messageId && loop) {
      loops.attachRoundThread({
        loopId: loop.id,
        round: loop.round,
        messageTs: notice.messageId,
        channel: job.inbound?.channel ?? null,
        at: now(),
      });
    }
    if (files.length) {
      const ctx = {
        key: job.key,
        channel: notice.channel ?? null,
        replyTo: notice.messageId ?? null,
        botId: botIdOfJob(job),
      };
      try {
        const posted = await adapter.postMedia(ctx, files);
        job.parts = [
          ...job.parts,
          { i: 1, kind: "media", messageId: null, hash: mediaHash(files), sentAt: isoNow() },
        ];
        if (posted?.degraded) {
          job.code = "E4001";
          appendLog({
            event: "delivery-degraded",
            code: "E4001",
            job: job.id,
            key: job.key,
            scope: "media",
            landed: "thread",
          });
        }
      } catch (error) {
        log("warn", "round-media", job.id, errorMessage(error));
        job.code = "E4001";
        appendLog({
          event: "delivery-degraded",
          code: "E4001",
          job: job.id,
          key: job.key,
          scope: "media",
          landed: "thread",
        });
      }
    }
    appendLog({
      event: "answer-sent",
      job: job.id,
      key: job.key,
      index: segment.index,
      chars: text.length,
      parts: 1,
    });
  }

  async function settleRoundDelivery(job: JobRecord, delivered: unknown) {
    if (delivered) {
      if (job.status !== "failed") job.status = "done";
      job.answer = undefined;
      job.updatedAt = isoNow();
      jobs.save(job);
      return job.status;
    }
    const entry = convs.get(job.key);
    const mainId = entry?.messageId ?? null;
    if (!mainId) return deliverRound(job);
    const answer = String(job.answer ?? "");
    const media = mediaPort.extractMedia(answer);
    const text = media.text.trim();
    const files = media.files;
    if (!text && !files.length) return deliverRound(job);
    const ctx = {
      key: job.key,
      channel: entry?.channel ?? null,
      replyTo: mainId,
      botId: botIdOfJob(job),
    };
    let sent = null;
    try {
      if (text) sent = await adapter.reply(ctx, text);
      if (files.length) await adapter.postMedia(ctx, files);
      job.parts = [
        ...(job.parts ?? []),
        {
          i: (job.parts ?? []).length,
          messageId: sent?.messageId ?? null,
          hash: hashOf(text || ""),
          sentAt: isoNow(),
        },
      ];
      appendLog({
        event: "answer-sent",
        job: job.id,
        key: job.key,
        index: job.parts.length,
        chars: text.length,
        parts: 1,
      });
    } catch (error) {
      log("warn", "round-thread", job.id, errorMessage(error));
      job.code = job.code ?? "E4001";
      appendLog({
        event: "delivery-degraded",
        code: "E4001",
        job: job.id,
        key: job.key,
        scope: "thread",
        landed: sent ? "thread" : "none",
      });
    }
    if (job.status !== "failed") job.status = "done";
    job.answer = undefined;
    job.updatedAt = isoNow();
    jobs.save(job);
    return job.status;
  }

  async function deliverRound(job: JobRecord) {
    const answer = String(job.answer ?? "");
    const media = mediaPort.extractMedia(answer);
    const text = media.text.trim();
    const files = media.files;
    if (isQuietBody(text) && !files.length) {
      job.status = "done";
      job.noop = true;
      job.answer = undefined;
      job.updatedAt = isoNow();
      jobs.save(job);
      appendLog({ event: "round-noop", job: job.id, key: job.key, bytes: Buffer.byteLength(text) });
      return job.status;
    }
    let notice: Awaited<ReturnType<NoticePort["emit"]>> | null = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        notice = await notices.emit({
          head: roundTitle(
            job.loop ? { id: job.loop.id, title: job.loop.title ?? null } : { id: "", title: null },
            job.loop?.round ?? 0,
          ),
          text,
          group: LOOP_GROUP,
          botId: botIdOfJob(job),
        });
        break;
      } catch (error) {
        log("warn", "round-deliver", `attempt=${attempt}`, errorMessage(error));
        job.deliveryAttempts = attempt;
        job.deliveryFailedAt = isoNow();
        if (attempt < MAX_DELIVERY_ATTEMPTS)
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0,
            ),
          );
      }
    }
    if (!notice) {
      job.status = "failed";
      job.error = job.error ?? "reply-failed";
      job.updatedAt = isoNow();
      jobs.save(job);
      return job.status;
    }
    job.noticeId = notice.id;
    job.parts = [
      { i: 0, messageId: notice.messageId ?? null, hash: hashOf(text), sentAt: isoNow() },
    ];
    const entry = convs.get(job.key);
    if (entry) {
      if (notice.messageId) entry.messageId = String(notice.messageId);
      if (notice.channel) entry.channel = String(notice.channel);
      convs.save(entry);
    }
    if (notice.messageId && job.loop) {
      loops.attachRoundThread({
        loopId: job.loop.id,
        round: job.loop.round,
        messageTs: notice.messageId,
        channel: job.inbound?.channel ?? null,
        at: now(),
      });
    }
    if (files.length) {
      const ctx = {
        key: job.key,
        channel: notice.channel ?? null,
        replyTo: notice.messageId ?? null,
        botId: botIdOfJob(job),
      };
      try {
        const posted = await adapter.postMedia(ctx, files);
        job.parts = [
          ...job.parts,
          { i: 1, kind: "media", messageId: null, hash: mediaHash(files), sentAt: isoNow() },
        ];
        if (posted?.degraded) {
          job.code = "E4001";
          appendLog({
            event: "delivery-degraded",
            code: "E4001",
            job: job.id,
            key: job.key,
            scope: "media",
            landed: "thread",
          });
        }
      } catch (error) {
        log("warn", "round-media", job.id, errorMessage(error));
        job.code = "E4001";
        appendLog({
          event: "delivery-degraded",
          code: "E4001",
          job: job.id,
          key: job.key,
          scope: "media",
          landed: "thread",
        });
      }
    }
    job.status = "done";
    job.answer = undefined;
    job.updatedAt = isoNow();
    jobs.save(job);
    return job.status;
  }

  async function startDueDeliveries() {
    for (const job of jobs.list()) {
      if (job.status !== "retrying") continue;
      const due = Date.parse(job.deliveryRetryAt ?? "");
      if (Number.isFinite(due) && due > now()) continue;
      if (keyIsBusy(job.key, job)) continue;
      job.status = "answered";
      job.updatedAt = isoNow();
      jobs.save(job);
      await deliver(job);
      return 1;
    }
    return 0;
  }

  return {
    replyToJob,
    redeliver,
    dropQueued,
    notRunningText,
    describeDeliveryFailure,
    mediaFor,
    conversationTarget,
    deliveryTarget,
    sendContext,
    deliverParts,
    deliver,
    uncertainPartOf,
    missingParts,
    retryPolicy,
    deliveryRetryWindowLeft,
    postUndelivered,
    deliveryScope,
    announceUndelivered,
    replyNow,
    sendAnswerSegment,
    deliverRoundMessage,
    isAnswerSegment,
    isQuietBody,
    isQuietAnswer,
    settleRoundDelivery,
    deliverRound,
    startDueDeliveries,
  };
}

export class DeliveryRuntime {
  private readonly impl: ReturnType<typeof createDeliveryImpl>;
  constructor(deps: DeliveryDeps) {
    this.impl = createDeliveryImpl(deps);
  }
  replyToJob = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["replyToJob"]>) =>
    this.impl.replyToJob(...args);
  redeliver = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["redeliver"]>) =>
    this.impl.redeliver(...args);
  dropQueued = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["dropQueued"]>) =>
    this.impl.dropQueued(...args);
  notRunningText = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["notRunningText"]>) =>
    this.impl.notRunningText(...args);
  describeDeliveryFailure = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["describeDeliveryFailure"]>
  ) => this.impl.describeDeliveryFailure(...args);
  mediaFor = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["mediaFor"]>) =>
    this.impl.mediaFor(...args);
  conversationTarget = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["conversationTarget"]>
  ) => this.impl.conversationTarget(...args);
  deliveryTarget = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["deliveryTarget"]>) =>
    this.impl.deliveryTarget(...args);
  sendContext = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["sendContext"]>) =>
    this.impl.sendContext(...args);
  deliverParts = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["deliverParts"]>) =>
    this.impl.deliverParts(...args);
  deliver = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["deliver"]>) =>
    this.impl.deliver(...args);
  uncertainPartOf = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["uncertainPartOf"]>
  ) => this.impl.uncertainPartOf(...args);
  missingParts = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["missingParts"]>) =>
    this.impl.missingParts(...args);
  retryPolicy = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["retryPolicy"]>) =>
    this.impl.retryPolicy(...args);
  deliveryRetryWindowLeft = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["deliveryRetryWindowLeft"]>
  ) => this.impl.deliveryRetryWindowLeft(...args);
  postUndelivered = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["postUndelivered"]>
  ) => this.impl.postUndelivered(...args);
  deliveryScope = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["deliveryScope"]>) =>
    this.impl.deliveryScope(...args);
  announceUndelivered = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["announceUndelivered"]>
  ) => this.impl.announceUndelivered(...args);
  replyNow = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["replyNow"]>) =>
    this.impl.replyNow(...args);
  sendAnswerSegment = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["sendAnswerSegment"]>
  ) => this.impl.sendAnswerSegment(...args);
  deliverRoundMessage = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["deliverRoundMessage"]>
  ) => this.impl.deliverRoundMessage(...args);
  isAnswerSegment = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["isAnswerSegment"]>
  ) => this.impl.isAnswerSegment(...args);
  isQuietBody = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["isQuietBody"]>) =>
    this.impl.isQuietBody(...args);
  isQuietAnswer = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["isQuietAnswer"]>) =>
    this.impl.isQuietAnswer(...args);
  settleRoundDelivery = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["settleRoundDelivery"]>
  ) => this.impl.settleRoundDelivery(...args);
  deliverRound = (...args: Parameters<ReturnType<typeof createDeliveryImpl>["deliverRound"]>) =>
    this.impl.deliverRound(...args);
  startDueDeliveries = (
    ...args: Parameters<ReturnType<typeof createDeliveryImpl>["startDueDeliveries"]>
  ) => this.impl.startDueDeliveries(...args);
}
