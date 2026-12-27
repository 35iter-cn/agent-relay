import { parseAt } from "../../domain/shared/time.ts";
import { utf8Bytes } from "../../domain/shared/bytes.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type { DeliveryDeps } from "../contracts/delivery.ts";
import type { DeliveryPort } from "../contracts/delivery-port.ts";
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
import { LOOP_GROUP } from "../shared/consts.ts";
import { isAnswerSegment, isQuietAnswer, isQuietBody } from "./delivery-rules.ts";
import { DeliveryControls } from "./delivery-controls.ts";
import { DeliveryRetry } from "./delivery-retry.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const MAX_DELIVERY_ATTEMPTS = 3;

export type { DeliveryDeps } from "../contracts/delivery.ts";

export class DeliveryRuntime implements DeliveryPort {
  private loops;
  private mediaPort;
  private adapter;
  private notices;
  private log;
  private appendLog;
  private isoNow;
  private now;
  private deliveryBackoff;
  private botIdOfJob;
  private clearProgress;
  private keyIsBusy;
  private jobs;
  private convs;
  redeliver;
  dropQueued;
  notRunningText;
  waitBackoff = async (attempt: number): Promise<void> => {
    const wait = Promise.withResolvers<void>();
    this.deps.clock.timers.setTimeout(
      wait.resolve,
      this.deliveryBackoff[Math.min(attempt - 1, this.deliveryBackoff.length - 1)] ?? 0,
    );
    await wait.promise;
  };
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
    this.loops = this.deps.stores.loops;
    this.mediaPort = this.deps.platform.mediaPort;
    this.adapter = this.deps.platform.adapter;
    this.notices = this.deps.platform.notices;
    this.log = this.deps.platform.log;
    this.appendLog = this.deps.platform.appendLog;
    this.isoNow = this.deps.clock.isoNow;
    this.now = this.deps.clock.now;
    this.deliveryBackoff = this.deps.ops.deliveryBackoff;
    this.botIdOfJob = this.deps.platform.botIdOfJob;
    this.clearProgress = this.deps.ops.clearProgress;
    this.keyIsBusy = this.deps.ops.keyIsBusy;
    this.jobs = this.deps.stores.jobs;
    this.convs = this.deps.stores.convs;
    const controls = new DeliveryControls(this.deps, {
      deliver: (job) => this.deliverAndRoute(job),
    });
    this.redeliver = controls.redeliver;
    this.dropQueued = controls.dropQueued;
    this.notRunningText = controls.notRunningText;
    this.describeDeliveryFailure = controls.describeDeliveryFailure;
    this.mediaFor = controls.mediaFor;
    this.conversationTarget = controls.conversationTarget;
    this.deliveryTarget = controls.deliveryTarget;
    this.sendContext = controls.sendContext;
    const retry = new DeliveryRetry(this.deps, {
      mediaFor: this.mediaFor,
      sendContext: this.sendContext,
    });
    this.uncertainPartOf = retry.uncertainPartOf;
    this.missingParts = retry.missingParts;
    this.retryPolicy = retry.retryPolicy;
    this.deliveryRetryWindowLeft = retry.deliveryRetryWindowLeft;
    this.postUndelivered = retry.postUndelivered;
    this.deliveryScope = retry.deliveryScope;
    this.announceUndelivered = retry.announceUndelivered;
    this.replyNow = retry.replyNow;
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
            new Job(job).setPart({
              i: step.i,
              messageId: String(located),
              hash: hashOf(step.text),
              sentAt: this.isoNow(),
              located: true,
            });
            new Job(job).touch(this.isoNow());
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
          new Job(job).setPart({
            i: step.i,
            kind: "media",
            messageId: null,
            hash: step.hash,
            sentAt: this.isoNow(),
          });
          this.jobs.save(job);
          if (posted?.degraded) {
            // The adapter already put the note in the thread; the log names what was lost.
            new Job(job).markCode("E4001");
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
          new Job(job).setPart({
            i: step.i,
            messageId: step.messageId ?? null,
            hash: hashOf(step.text),
            sentAt: this.isoNow(),
          });
          this.jobs.save(job);
        } else {
          const sent = await this.adapter.reply(this.sendContext(job), step.text ?? "");
          if (!sent?.messageId)
            throw deliveryError("reply returned no messageId", { code: "no-message-id" });
          new Job(job).setPart({
            i: step.i,
            messageId: String(sent.messageId),
            hash: hashOf(step.text),
            sentAt: this.isoNow(),
          });
          this.jobs.save(job);
        }
        new Job(job).touch(this.isoNow());
        this.jobs.save(job);
      } catch (error) {
        new Job(job).setPart({
          i: step.i,
          messageId: null,
          hash: hashOf(step.text ?? ""),
          sentAt: this.isoNow(),
          uncertainSince: job.parts.find((part) => part.i === step.i)?.uncertainSince ?? this.now(),
        });
        this.jobs.save(job);
        this.log("error", "reply", errorMessage(error));
        throw error;
      }
    }
    return true;
  };
  deliverAndRoute = async (job: JobRecord) => {
    const outcome = await this.deliver(job);
    if (!outcome.failed) await this.deps.ops.route(job, { type: "delivery-settled" });
    else
      await this.deps.ops.route(job, {
        type: "delivery-failed",
        retryable: outcome.retryable,
      });
    return outcome;
  };
  deliver = async (job: JobRecord): Promise<{ failed: boolean; retryable: boolean }> => {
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
        new Job(job).recordDeliveryFailure({
          at: this.isoNow(),
          error: this.describeDeliveryFailure(error),
        });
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
        if (attempt < MAX_DELIVERY_ATTEMPTS) await this.waitBackoff(attempt);
      }
    }
    const failed = Boolean(failure);
    if (!failed) {
      new Job(job).clearDeliveryFailure();
      this.jobs.save(job);
    }
    await this.clearProgress(job);
    return { failed, retryable: failed ? isRetryable(failure) : false };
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
        new Job(job).setPart({
          i: nextIndex,
          messageId,
          hash: step.hash ?? hashOf(step.text ?? ""),
          sentAt: this.isoNow(),
          kind: step.kind === "media" ? "media" : "stream",
        });
        new Job(job).touch(this.isoNow());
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
      this.deps.stores.runtime.rememberText(job.key, segment.text);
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
        channel: roundState.primaryChannel,
        replyTo: roundState.primaryMessageId,
        botId: this.botIdOfJob(job),
      };
      try {
        const sent = await this.adapter.reply(ctx, text);
        roundState.sent = true;
        if (files.length) await this.adapter.postMedia(ctx, files);
        new Job(job).setPart({
          i: (job.parts ?? []).length,
          messageId: sent?.messageId ?? null,
          hash: hashOf(text),
          sentAt: this.isoNow(),
        });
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
        new Job(job).recordDeliveryAttempt({ attempt, failedAt: this.isoNow() });
        if (attempt < MAX_DELIVERY_ATTEMPTS) await this.waitBackoff(attempt);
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
    roundState.primaryMessageId = notice.messageId ? String(notice.messageId) : null;
    roundState.primaryChannel = notice.channel ? String(notice.channel) : null;
    new Job(job).bindNotice(notice.id);
    new Job(job).setPart({
      i: 0,
      messageId: notice.messageId ?? null,
      hash: hashOf(text),
      sentAt: this.isoNow(),
    });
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
        new Job(job).setPart({
          i: 1,
          kind: "media",
          messageId: null,
          hash: mediaHash(files),
          sentAt: this.isoNow(),
        });
        if (posted?.degraded) {
          new Job(job).markCode("E4001");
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
        new Job(job).markCode("E4001");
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
      new Job(job).setPart({
        i: (job.parts ?? []).length,
        messageId: sent?.messageId ?? null,
        hash: hashOf(text || ""),
        sentAt: this.isoNow(),
      });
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
      new Job(job).ensureCode("E4001");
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
        bytes: utf8Bytes(text),
      });
      return job.status;
    }
    let notice: Awaited<ReturnType<NoticePort["emit"]>> | null = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        notice = await this.notices.emit({
          head: roundTitle(
            (() => {
              const b = this.deps.stores.runtime.loopFor(job) ?? job.loop;
              return b ? { id: b.id, title: b.title ?? null } : { id: "", title: null };
            })(),
            (() => {
              const b = this.deps.stores.runtime.loopFor(job) ?? job.loop;
              return b?.round ?? 0;
            })(),
          ),
          text,
          group: LOOP_GROUP,
          botId: this.botIdOfJob(job),
        });
        break;
      } catch (error) {
        this.log("warn", "round-deliver", `attempt=${attempt}`, errorMessage(error));
        new Job(job).recordDeliveryAttempt({ attempt, failedAt: this.isoNow() });
        if (attempt < MAX_DELIVERY_ATTEMPTS) await this.waitBackoff(attempt);
      }
    }
    if (!notice) {
      new Job(job).fail({ error: job.error ?? "reply-failed", at: this.isoNow() });
      this.jobs.save(job);
      return job.status;
    }
    new Job(job).bindNotice(notice.id);
    new Job(job).setPart({
      i: 0,
      messageId: notice.messageId ?? null,
      hash: hashOf(text),
      sentAt: this.isoNow(),
    });
    const entry = this.convs.get(job.key);
    if (entry) {
      new Thread(entry).touch({
        ...(notice.messageId ? { messageId: String(notice.messageId) } : {}),
        ...(notice.channel ? { channel: String(notice.channel) } : {}),
      });
      this.convs.save(entry);
    }
    const blob2 = this.deps.stores.runtime.loopFor(job) ?? job.loop;
    if (notice.messageId && blob2) {
      this.loops.attachRoundThread({
        loopId: blob2.id,
        round: blob2.round,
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
        new Job(job).setPart({
          i: 1,
          kind: "media",
          messageId: null,
          hash: mediaHash(files),
          sentAt: this.isoNow(),
        });
        if (posted?.degraded) {
          new Job(job).markCode("E4001");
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
        new Job(job).markCode("E4001");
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
  startDueDeliveries = async (route: (job: JobRecord) => Promise<void>) => {
    for (const job of this.jobs.list()) {
      if (job.status !== "retrying") continue;
      const due = parseAt(job.deliveryRetryAt);
      if (due != null && due > this.now()) continue;
      if (this.keyIsBusy(job.key, job)) continue;
      await route(job);
      return 1;
    }
    return 0;
  };
}
