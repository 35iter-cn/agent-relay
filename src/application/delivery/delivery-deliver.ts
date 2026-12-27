import type { NoticePort } from "../contracts/notice.ts";
import type { DeliveryDeps } from "../contracts/delivery.ts";
import type {
  DeliverySegment,
  JobRecord,
  RoundState,
  TurnRunRecord,
} from "../contracts/runtime.ts";
import { deliveryError, hashOf, isRetryable, planParts } from "../../domain/jobs/delivery.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { Thread } from "../../domain/threads/entity.ts";
import { mediaHash } from "../../domain/jobs/media.ts";
import { roundTitle } from "../../domain/loops/round.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { LOOP_GROUP } from "../shared/consts.ts";
import { isAnswerSegment, isQuietAnswer, isQuietBody } from "./delivery-rules.ts";
import { DeliveryControls } from "./delivery-controls.ts";
import { DeliveryRetry } from "./delivery-retry.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const MAX_DELIVERY_ATTEMPTS = 3;

export type { DeliveryDeps } from "../contracts/delivery.ts";

export class DeliveryRuntime {
  private loops;
  private mediaPort;
  private adapter;
  private notices;
  private log;
  private appendLog;
  private isoNow;
  private now;
  private lastDeliveredText;
  private deliveryBackoff;
  private botIdOfJob;
  private clearProgress;
  private keyIsBusy;
  private jobs;
  private convs;
  redeliver;
  dropQueued;
  notRunningText;
  describeDeliveryFailure;
  mediaFor;
  conversationTarget;
  deliveryTarget;
  sendContext;
  uncertainPartOf;
  missingParts;
  retryPolicy;
  deliveryRetryWindowLeft;
  postUndelivered;
  deliveryScope;
  announceUndelivered;
  replyNow;
  constructor(private readonly deps: DeliveryDeps) {
    this.loops = this.deps.loops;
    this.mediaPort = this.deps.mediaPort;
    this.adapter = this.deps.adapter;
    this.notices = this.deps.notices;
    this.log = this.deps.log;
    this.appendLog = this.deps.appendLog;
    this.isoNow = this.deps.isoNow;
    this.now = this.deps.now;
    this.lastDeliveredText = this.deps.lastDeliveredText;
    this.deliveryBackoff = this.deps.deliveryBackoff;
    this.botIdOfJob = this.deps.botIdOfJob;
    this.clearProgress = this.deps.clearProgress;
    this.keyIsBusy = this.deps.keyIsBusy;
    this.jobs = this.deps.jobs;
    this.convs = this.deps.convs;
    const __tmp15 = new DeliveryControls(this.deps, { deliver: (job) => this.deliver(job) });
    this.redeliver = __tmp15.redeliver;
    this.dropQueued = __tmp15.dropQueued;
    this.notRunningText = __tmp15.notRunningText;
    this.describeDeliveryFailure = __tmp15.describeDeliveryFailure;
    this.mediaFor = __tmp15.mediaFor;
    this.conversationTarget = __tmp15.conversationTarget;
    this.deliveryTarget = __tmp15.deliveryTarget;
    this.sendContext = __tmp15.sendContext;
    const __tmp24 = new DeliveryRetry(this.deps, {
      mediaFor: this.mediaFor,
      sendContext: this.sendContext,
    });
    this.uncertainPartOf = __tmp24.uncertainPartOf;
    this.missingParts = __tmp24.missingParts;
    this.retryPolicy = __tmp24.retryPolicy;
    this.deliveryRetryWindowLeft = __tmp24.deliveryRetryWindowLeft;
    this.postUndelivered = __tmp24.postUndelivered;
    this.deliveryScope = __tmp24.deliveryScope;
    this.announceUndelivered = __tmp24.announceUndelivered;
    this.replyNow = __tmp24.replyNow;
  }
  isAnswerSegment = isAnswerSegment;
  isQuietBody = isQuietBody;
  isQuietAnswer = isQuietAnswer;
  replyToJob = async (job: JobRecord | null, text: string) => {
    if (!job) return false;
    try {
      await this.adapter.reply(this.sendContext(job), text);
      return true;
    } catch (error) {
      this.log("error", "action-reply", errorMessage(error));
      return false;
    }
  };
  deliverParts = async (job: JobRecord) => {
    const media = this.mediaFor(job);
    if (job.answer == null && !media) return;
    const plan = planParts({
      answer: media ? media.text : (job.answer ?? ""),
      parts: job.parts,
      chunkLimit: this.adapter.chunkLimit,
      canEdit: true,
      media,
    });
    for (const step of plan) {
      if (step.action === "skip") continue;
      // Before another part touches the platform, the state that decided it is on disk — and
      // after the previous part was recorded, that record is on disk too.
      try {
        if (step.action === "locate-or-send") {
          const located = await this.adapter.locateReply(this.sendContext(job), {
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
                sentAt: this.isoNow(),
                located: true,
              },
            ];
            job.updatedAt = this.isoNow();
            this.jobs.save(job);
            this.jobs.save(job);
            this.appendLog({
              event: "delivery-located",
              job: job.id,
              key: job.key,
              part: step.i,
              messageId: String(located),
            });
            continue;
          }
          this.appendLog({
            event: "delivery-locate-missed",
            job: job.id,
            key: job.key,
            part: step.i,
          });
        }
        if (step.kind === "media") {
          const posted = await this.adapter.postMedia(this.sendContext(job), step.files);
          job.parts = [
            ...job.parts.filter((part) => part.i !== step.i),
            { i: step.i, kind: "media", messageId: null, hash: step.hash, sentAt: this.isoNow() },
          ];
          this.jobs.save(job);
          if (posted?.degraded) {
            // The adapter already put the note in the thread; the log names what was lost.
            job.code = "E4001";
            this.appendLog({
              event: "delivery-degraded",
              code: "E4001",
              job: job.id,
              key: job.key,
              scope: "media",
              landed: "thread",
            });
          }
        } else if (step.action === "edit") {
          const ok = await this.adapter.edit(
            this.sendContext(job),
            step.messageId ?? null,
            step.text ?? "",
          );
          if (!ok) {
            this.log("warn", "edit-skip", job.id, step.i);
            continue;
          }
          job.parts = [
            ...job.parts.filter((part) => part.i !== step.i),
            {
              i: step.i,
              messageId: step.messageId ?? null,
              hash: hashOf(step.text),
              sentAt: this.isoNow(),
            },
          ];
          this.jobs.save(job);
        } else {
          const sent = await this.adapter.reply(this.sendContext(job), step.text ?? "");
          if (!sent?.messageId)
            throw deliveryError("reply returned no messageId", { code: "no-message-id" });
          job.parts = [
            ...job.parts.filter((part) => part.i !== step.i),
            {
              i: step.i,
              messageId: String(sent.messageId),
              hash: hashOf(step.text),
              sentAt: this.isoNow(),
            },
          ];
          this.jobs.save(job);
        }
        job.updatedAt = this.isoNow();
        this.jobs.save(job);
      } catch (error) {
        job.parts = [
          ...job.parts.filter((part) => part.i !== step.i),
          {
            i: step.i,
            messageId: null,
            hash: hashOf(step.text ?? ""),
            sentAt: this.isoNow(),
            uncertainSince:
              job.parts.find((part) => part.i === step.i)?.uncertainSince ?? this.now(),
          },
        ];
        this.jobs.save(job);
        this.log("error", "reply", errorMessage(error));
        throw error;
      }
    }
    return true;
  };
  deliver = async (job: JobRecord): Promise<string> => {
    let failure: unknown = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        await this.deliverParts(job);
        failure = null;
        if (attempt > 1)
          this.appendLog({
            event: "delivery-retried",
            job: job.id,
            key: job.key,
            attempts: attempt - 1,
          });
        break;
      } catch (error) {
        failure = error;
        job.deliveryAttempts = (job.deliveryAttempts ?? 0) + 1;
        job.deliveryFailedAt = job.deliveryFailedAt ?? this.isoNow();
        job.deliveryError = this.describeDeliveryFailure(error);
        this.jobs.save(job);
        this.appendLog({
          event: "delivery-failed",
          code: "E4001",
          job: job.id,
          key: job.key,
          attempt,
          part: this.uncertainPartOf(job),
          scope: this.deliveryScope(job),
          retryable: isRetryable(error),
          error: errorMessage(error),
        });
        if (!isRetryable(error)) break;
        if (attempt < MAX_DELIVERY_ATTEMPTS)
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              this.deliveryBackoff[Math.min(attempt - 1, this.deliveryBackoff.length - 1)] ?? 0,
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
      this.jobs.save(job);
    }
    await this.clearProgress(job);
    if (failed && job.status === "answered") {
      const windowLeft = this.deliveryRetryWindowLeft(job);
      if (isRetryable(failure) && windowLeft > 0) {
        new Job(job).retryDelivery({
          deliveryRetryAt: isoAt(
            this.now() + Math.min(this.retryPolicy(job).intervalMs, windowLeft),
          ),
        });
        this.appendLog({
          event: "delivery-retry-scheduled",
          job: job.id,
          key: job.key,
          at: job.deliveryRetryAt,
        });
      } else {
        new Job(job).fail({ error: "reply-failed", at: this.isoNow() });
        await this.announceUndelivered(job);
      }
    } else if (!failed && job.status === "answered") {
      new Job(job).settleDelivery({});
    }
    job.updatedAt = this.isoNow();
    this.jobs.save(job);
    return job.status;
  };
  sendAnswerSegment = async (job: JobRecord, segment: DeliverySegment, run: TurnRunRecord) => {
    const media = this.mediaFor({ answer: segment.text });
    const plan = planParts({
      answer: media ? media.text : segment.text,
      parts: [],
      chunkLimit: this.adapter.chunkLimit,
      canEdit: false,
      media,
    });
    try {
      let sent = 0;
      // The answer goes to the platform before the job records it (that is today's order);
      // whatever state the turn already decided on is on disk before the first frame.
      for (const step of plan) {
        if (step.action === "skip") continue;
        let messageId: string | null = null;
        if (step.kind === "media") await this.adapter.postMedia(this.sendContext(job), step.files);
        else messageId = await this.replyNow(job, step.text ?? "");
        const nextIndex = (job.parts ?? []).length;
        job.parts = [
          ...(job.parts ?? []),
          {
            i: nextIndex,
            messageId,
            hash: step.hash ?? hashOf(step.text ?? ""),
            sentAt: this.isoNow(),
            kind: step.kind === "media" ? "media" : "stream",
          },
        ];
        job.updatedAt = this.isoNow();
        this.jobs.save(job);
        sent += 1;
      }
      this.appendLog({
        event: "answer-sent",
        job: job.id,
        key: job.key,
        index: segment.index,
        chars: segment.text.length,
        parts: sent,
      });
      this.lastDeliveredText.set(job.key, segment.text);
    } catch (error) {
      run.undelivered.push(segment.text);
      this.appendLog({
        event: "answer-failed",
        job: job.id,
        key: job.key,
        index: segment.index,
        error: errorMessage(error),
      });
    }
  };
  deliverRoundMessage = async (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
    roundState: RoundState,
  ) => {
    const media = this.mediaPort.extractMedia(segment.text);
    const text = media.text.trim();
    const files = media.files;
    if (isQuietBody(text) && !files.length) {
      this.appendLog({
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
        botId: this.botIdOfJob(job),
      };
      try {
        const sent = await this.adapter.reply(ctx, text);
        roundState.sent = true;
        if (files.length) await this.adapter.postMedia(ctx, files);
        job.parts = [
          ...(job.parts ?? []),
          {
            i: (job.parts ?? []).length,
            messageId: sent?.messageId ?? null,
            hash: hashOf(text),
            sentAt: this.isoNow(),
          },
        ];
        this.appendLog({
          event: "answer-sent",
          job: job.id,
          key: job.key,
          index: segment.index,
          chars: text.length,
          parts: 1,
        });
      } catch (error) {
        run.undelivered.push(segment.text);
        this.appendLog({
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
        notice = await this.notices.emit({
          head: roundTitle(
            loop ? { id: loop.id, title: loop.title ?? null } : { id: "", title: null },
            loop?.round ?? 0,
          ),
          text,
          group: LOOP_GROUP,
          botId: this.botIdOfJob(job),
        });
        break;
      } catch (error) {
        this.log("warn", "round-deliver", `attempt=${attempt}`, errorMessage(error));
        job.deliveryAttempts = attempt;
        job.deliveryFailedAt = this.isoNow();
        if (attempt < MAX_DELIVERY_ATTEMPTS)
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              this.deliveryBackoff[Math.min(attempt - 1, this.deliveryBackoff.length - 1)] ?? 0,
            ),
          );
      }
    }
    if (!notice) {
      run.undelivered.push(segment.text);
      this.appendLog({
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
      { i: 0, messageId: notice.messageId ?? null, hash: hashOf(text), sentAt: this.isoNow() },
    ];
    const entry = this.convs.get(job.key);
    if (entry) {
      new Thread(entry).touch({
        ...(notice.messageId ? { messageId: String(notice.messageId) } : {}),
        ...(notice.channel ? { channel: String(notice.channel) } : {}),
      });
      this.convs.save(entry);
    }
    if (notice.messageId && loop) {
      this.loops.attachRoundThread({
        loopId: loop.id,
        round: loop.round,
        messageTs: notice.messageId,
        channel: job.inbound?.channel ?? null,
        at: this.now(),
      });
    }
    if (files.length) {
      const ctx = {
        key: job.key,
        channel: notice.channel ?? null,
        replyTo: notice.messageId ?? null,
        botId: this.botIdOfJob(job),
      };
      try {
        const posted = await this.adapter.postMedia(ctx, files);
        job.parts = [
          ...job.parts,
          { i: 1, kind: "media", messageId: null, hash: mediaHash(files), sentAt: this.isoNow() },
        ];
        if (posted?.degraded) {
          job.code = "E4001";
          this.appendLog({
            event: "delivery-degraded",
            code: "E4001",
            job: job.id,
            key: job.key,
            scope: "media",
            landed: "thread",
          });
        }
      } catch (error) {
        this.log("warn", "round-media", job.id, errorMessage(error));
        job.code = "E4001";
        this.appendLog({
          event: "delivery-degraded",
          code: "E4001",
          job: job.id,
          key: job.key,
          scope: "media",
          landed: "thread",
        });
      }
    }
    this.appendLog({
      event: "answer-sent",
      job: job.id,
      key: job.key,
      index: segment.index,
      chars: text.length,
      parts: 1,
    });
  };
  settleRoundDelivery = async (job: JobRecord, delivered: unknown) => {
    if (delivered) {
      new Job(job).settleDelivery({ at: this.isoNow(), keepFailed: true });
      this.jobs.save(job);
      return job.status;
    }
    const entry = this.convs.get(job.key);
    const mainId = entry?.messageId ?? null;
    if (!mainId) return this.deliverRound(job);
    const answer = String(job.answer ?? "");
    const media = this.mediaPort.extractMedia(answer);
    const text = media.text.trim();
    const files = media.files;
    if (!text && !files.length) return this.deliverRound(job);
    const ctx = {
      key: job.key,
      channel: entry?.channel ?? null,
      replyTo: mainId,
      botId: this.botIdOfJob(job),
    };
    let sent = null;
    try {
      if (text) sent = await this.adapter.reply(ctx, text);
      if (files.length) await this.adapter.postMedia(ctx, files);
      job.parts = [
        ...(job.parts ?? []),
        {
          i: (job.parts ?? []).length,
          messageId: sent?.messageId ?? null,
          hash: hashOf(text || ""),
          sentAt: this.isoNow(),
        },
      ];
      this.appendLog({
        event: "answer-sent",
        job: job.id,
        key: job.key,
        index: job.parts.length,
        chars: text.length,
        parts: 1,
      });
    } catch (error) {
      this.log("warn", "round-thread", job.id, errorMessage(error));
      job.code = job.code ?? "E4001";
      this.appendLog({
        event: "delivery-degraded",
        code: "E4001",
        job: job.id,
        key: job.key,
        scope: "thread",
        landed: sent ? "thread" : "none",
      });
    }
    new Job(job).settleDelivery({ at: this.isoNow(), keepFailed: true });
    this.jobs.save(job);
    return job.status;
  };
  deliverRound = async (job: JobRecord) => {
    const answer = String(job.answer ?? "");
    const media = this.mediaPort.extractMedia(answer);
    const text = media.text.trim();
    const files = media.files;
    if (isQuietBody(text) && !files.length) {
      new Job(job).settleDelivery({ at: this.isoNow(), noop: true });
      this.jobs.save(job);
      this.appendLog({
        event: "round-noop",
        job: job.id,
        key: job.key,
        bytes: Buffer.byteLength(text),
      });
      return job.status;
    }
    let notice: Awaited<ReturnType<NoticePort["emit"]>> | null = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        notice = await this.notices.emit({
          head: roundTitle(
            job.loop ? { id: job.loop.id, title: job.loop.title ?? null } : { id: "", title: null },
            job.loop?.round ?? 0,
          ),
          text,
          group: LOOP_GROUP,
          botId: this.botIdOfJob(job),
        });
        break;
      } catch (error) {
        this.log("warn", "round-deliver", `attempt=${attempt}`, errorMessage(error));
        job.deliveryAttempts = attempt;
        job.deliveryFailedAt = this.isoNow();
        if (attempt < MAX_DELIVERY_ATTEMPTS)
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              this.deliveryBackoff[Math.min(attempt - 1, this.deliveryBackoff.length - 1)] ?? 0,
            ),
          );
      }
    }
    if (!notice) {
      new Job(job).fail({ error: job.error ?? "reply-failed", at: this.isoNow() });
      this.jobs.save(job);
      return job.status;
    }
    job.noticeId = notice.id;
    job.parts = [
      { i: 0, messageId: notice.messageId ?? null, hash: hashOf(text), sentAt: this.isoNow() },
    ];
    const entry = this.convs.get(job.key);
    if (entry) {
      new Thread(entry).touch({
        ...(notice.messageId ? { messageId: String(notice.messageId) } : {}),
        ...(notice.channel ? { channel: String(notice.channel) } : {}),
      });
      this.convs.save(entry);
    }
    if (notice.messageId && job.loop) {
      this.loops.attachRoundThread({
        loopId: job.loop.id,
        round: job.loop.round,
        messageTs: notice.messageId,
        channel: job.inbound?.channel ?? null,
        at: this.now(),
      });
    }
    if (files.length) {
      const ctx = {
        key: job.key,
        channel: notice.channel ?? null,
        replyTo: notice.messageId ?? null,
        botId: this.botIdOfJob(job),
      };
      try {
        const posted = await this.adapter.postMedia(ctx, files);
        job.parts = [
          ...job.parts,
          { i: 1, kind: "media", messageId: null, hash: mediaHash(files), sentAt: this.isoNow() },
        ];
        if (posted?.degraded) {
          job.code = "E4001";
          this.appendLog({
            event: "delivery-degraded",
            code: "E4001",
            job: job.id,
            key: job.key,
            scope: "media",
            landed: "thread",
          });
        }
      } catch (error) {
        this.log("warn", "round-media", job.id, errorMessage(error));
        job.code = "E4001";
        this.appendLog({
          event: "delivery-degraded",
          code: "E4001",
          job: job.id,
          key: job.key,
          scope: "media",
          landed: "thread",
        });
      }
    }
    new Job(job).settleDelivery({ at: this.isoNow() });
    this.jobs.save(job);
    return job.status;
  };
  startDueDeliveries = async () => {
    for (const job of this.jobs.list()) {
      if (job.status !== "retrying") continue;
      const due = Date.parse(job.deliveryRetryAt ?? "");
      if (Number.isFinite(due) && due > this.now()) continue;
      if (this.keyIsBusy(job.key, job)) continue;
      new Job(job).resumeDelivery(this.isoNow());
      this.jobs.save(job);
      await this.deliver(job);
      return 1;
    }
    return 0;
  };
}
