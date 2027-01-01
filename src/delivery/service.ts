import { log } from "../shared/log.ts";
import { errorCode, errorMessage } from "../shared/errors.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { messageText, replyText } from "../notices/replies.ts";
import type { NoticeService } from "../notices/service.ts";
import type { ChatPlatform, ReplyTarget } from "../shared/messaging.ts";
import type { Timers } from "../shared/clock.ts";
import { deliveryError, isRetryable } from "./errors.ts";
import { hashOf, mediaHash, planParts, retryPolicy as policyOf } from "./plan.ts";
import { isQuietBody } from "./rules.ts";
import type { Delivery, MediaPayload } from "./model.ts";
import { DeliveryStore } from "./store.ts";

const MAX_ATTEMPTS = 3;

export interface DeliveryDeps {
  store: DeliveryStore;
  platform: ChatPlatform;
  notices: NoticeService;
  extractMedia: (text: string) => MediaPayload;
  now: () => number;
  timers: Timers;
  backoff?: number[];
}

export interface DeliveryOutcome {
  failed: boolean;
  retryable: boolean;
  quiet?: boolean;
}

export class DeliveryService {
  private readonly backoff: number[];

  constructor(private readonly deps: DeliveryDeps) {
    this.backoff = deps.backoff ?? [1_500, 5_000, 15_000];
  }

  create(input: {
    turnId: string;
    target: Delivery["state"]["target"];
    content: string;
    state?: Delivery["state"]["state"];
  }): Delivery {
    const existing = this.deps.store.byTurn(input.turnId);
    if (existing) return existing;
    const now = this.deps.now();
    return this.deps.store.create({
      id: `delivery-${input.turnId}`,
      turnId: input.turnId,
      target: input.target,
      content: input.content,
      state: input.state ?? "pending",
      now,
    });
  }

  byTurn(turnId: string): Delivery | null {
    return this.deps.store.byTurn(turnId);
  }

  byId(id: string): Delivery | null {
    return this.deps.store.byId(id);
  }

  private context(delivery: Delivery, extra: Partial<ReplyTarget> = {}): ReplyTarget {
    const target = delivery.state.target;
    return {
      turnId: delivery.state.turnId,
      channel: target.channel,
      thread: target.thread ?? target.replyTo,
      replyTo: target.replyTo ?? target.thread,
      botId: target.botId,
      ...extra,
    };
  }

  mediaFor(content: string): MediaPayload | null {
    const media = this.deps.extractMedia(content);
    return media.files.length || media.invalid.length ? media : null;
  }

  retryPolicy(delivery: Delivery) {
    const media = this.mediaFor(delivery.state.content);
    return policyOf(
      delivery.state.parts,
      delivery.state.content,
      media,
      this.deps.platform.chunkLimit,
    );
  }

  retryWindowLeft(delivery: Delivery): number {
    if (delivery.state.failedAt == null) return 0;
    const policy = this.retryPolicy(delivery);
    return policy.windowMs - (this.deps.now() - delivery.state.failedAt);
  }

  private async wait(attempt: number): Promise<void> {
    const ms = this.backoff[Math.min(attempt - 1, this.backoff.length - 1)] ?? 0;
    if (!ms) return;
    await new Promise<void>((resolve) => {
      this.deps.timers.setTimeout(resolve, ms);
    });
  }

  private describeFailure(error: unknown): string {
    const message = error == null ? "reply-failed" : errorMessage(error);
    const code = errorCode(error);
    return code && !message.includes(String(code)) ? `${code}: ${message}` : message;
  }

  async deliver(id: string): Promise<DeliveryOutcome> {
    const delivery = this.deps.store.byId(id);
    if (!delivery) return { failed: true, retryable: false };
    if (delivery.state.state === "delivered" || delivery.state.state === "quiet") {
      return { failed: false, retryable: false, quiet: delivery.state.state === "quiet" };
    }
    return delivery.state.target.kind === "notice"
      ? this.deliverNotice(delivery)
      : this.deliverReply(delivery);
  }

  private async deliverReply(delivery: Delivery): Promise<DeliveryOutcome> {
    const content = delivery.state.content;
    let failure: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        await this.deliverParts(delivery, content);
        failure = null;
        break;
      } catch (error) {
        failure = error;
        log("error", "reply", errorMessage(error));
        if (!isRetryable(error)) break;
        if (attempt < MAX_ATTEMPTS) await this.wait(attempt);
      }
    }
    const at = this.deps.now();
    if (failure) {
      const message = this.describeFailure(failure);
      delivery.state.failedAt ??= at;
      delivery.state.error = message;
      delivery.state.attempts += 1;
      delivery.state.updatedAt = at;
      this.deps.store.save(delivery);
      return { failed: true, retryable: isRetryable(failure) };
    }
    delivery.markDelivered(at);
    this.deps.store.save(delivery);
    return { failed: false, retryable: false };
  }

  private async deliverParts(delivery: Delivery, content: string): Promise<void> {
    const media = this.mediaFor(content);
    if (content == null && !media) return;
    const plan = planParts({
      answer: media ? media.text : content,
      parts: delivery.state.parts,
      chunkLimit: this.deps.platform.chunkLimit,
      canEdit: true,
      media,
    });
    const ctx = this.context(delivery);
    for (const step of plan) {
      if (step.action === "skip") continue;
      try {
        if (step.action === "locate-or-send") {
          const located = await this.deps.platform.locateReply(ctx, {
            text: step.text,
            since: step.since,
          });
          if (located) {
            const at = this.deps.now();
            delivery.setPart({
              seq: step.seq,
              messageId: String(located),
              hash: hashOf(step.text),
              sentAt: at,
              located: true,
            });
            this.deps.store.savePart(
              delivery.id,
              delivery.state.parts.find((p) => p.seq === step.seq)!,
            );
            delivery.state.updatedAt = at;
            this.deps.store.save(delivery);
            continue;
          }
        }
        if (step.kind === "media") {
          const posted = await this.deps.platform.postMedia(ctx, step.files);
          const at = this.deps.now();
          const part = {
            seq: step.seq,
            kind: "media",
            messageId: null,
            hash: step.hash,
            sentAt: at,
          };
          delivery.setPart(part);
          this.deps.store.savePart(delivery.id, part);
          if (posted?.degraded) delivery.state.error = "E4001";
          delivery.state.updatedAt = at;
          this.deps.store.save(delivery);
          continue;
        }
        if (step.action === "edit") {
          const ok = await this.deps.platform.edit(ctx, step.messageId ?? null, step.text ?? "");
          if (!ok) {
            log("warn", "edit-skip", delivery.state.turnId, step.seq);
            continue;
          }
          const at = this.deps.now();
          const part = {
            seq: step.seq,
            messageId: step.messageId ?? null,
            hash: hashOf(step.text),
            sentAt: at,
          };
          delivery.setPart(part);
          this.deps.store.savePart(delivery.id, part);
          delivery.state.updatedAt = at;
          this.deps.store.save(delivery);
          continue;
        }
        const sent = await this.deps.platform.reply(ctx, step.text ?? "");
        if (!sent?.messageId)
          throw deliveryError("reply returned no messageId", { code: "no-message-id" });
        const at = this.deps.now();
        const part = {
          seq: step.seq,
          messageId: String(sent.messageId),
          hash: hashOf(step.text),
          sentAt: at,
        };
        delivery.setPart(part);
        this.deps.store.savePart(delivery.id, part);
        delivery.state.updatedAt = at;
        this.deps.store.save(delivery);
      } catch (error) {
        const at = this.deps.now();
        const prev = delivery.state.parts.find((part) => part.seq === step.seq);
        const part = {
          seq: step.seq,
          messageId: null,
          hash: hashOf(step.text ?? ""),
          sentAt: at,
          uncertainSince: prev?.uncertainSince ?? at,
        };
        delivery.setPart(part);
        this.deps.store.savePart(delivery.id, part);
        delivery.state.updatedAt = at;
        this.deps.store.save(delivery);
        throw error;
      }
    }
  }

  private async deliverNotice(delivery: Delivery): Promise<DeliveryOutcome> {
    const media = this.mediaFor(delivery.state.content);
    const text = (media ? media.text : delivery.state.content).trim();
    const files = media?.files ?? [];
    const at = this.deps.now();
    if (isQuietBody(text) && !files.length) {
      delivery.markQuiet(at);
      this.deps.store.save(delivery);
      return { failed: false, retryable: false, quiet: true };
    }
    let notice: Awaited<ReturnType<NoticeService["emit"]>> | null = null;
    let failure: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        notice = await this.deps.notices.emit({
          head: delivery.state.target.title ?? "",
          text,
          group: delivery.state.target.group ?? "loop",
          botId: delivery.state.target.botId,
          at,
        });
        failure = null;
        break;
      } catch (error) {
        failure = error;
        log("warn", "round-deliver", `attempt=${attempt}`, errorMessage(error));
        delivery.state.attempts += 1;
        delivery.state.failedAt ??= this.deps.now();
        delivery.state.updatedAt = this.deps.now();
        this.deps.store.save(delivery);
        if (attempt < MAX_ATTEMPTS) await this.wait(attempt);
      }
    }
    if (!notice) {
      const message = this.describeFailure(failure);
      delivery.markFailed(message, this.deps.now());
      this.deps.store.save(delivery);
      return { failed: true, retryable: isRetryable(failure) };
    }
    delivery.state.target.channel = delivery.state.target.channel ?? notice.channel;
    const part = {
      seq: 0,
      messageId: notice.messageId,
      hash: hashOf(text),
      sentAt: this.deps.now(),
    };
    delivery.setPart(part);
    this.deps.store.savePart(delivery.id, part);
    if (files.length) {
      try {
        const posted = await this.deps.platform.postMedia(
          {
            turnId: delivery.state.turnId,
            channel: notice.channel,
            thread: notice.messageId,
            replyTo: notice.messageId,
            botId: delivery.state.target.botId,
          },
          files,
        );
        const mediaPart = {
          seq: 1,
          kind: "media",
          messageId: null,
          hash: mediaHash(files),
          sentAt: this.deps.now(),
        };
        delivery.setPart(mediaPart);
        this.deps.store.savePart(delivery.id, mediaPart);
        if (posted?.degraded) delivery.state.error = "E4001";
      } catch (error) {
        log("warn", "round-media", delivery.state.turnId, errorMessage(error));
        delivery.state.error = "E4001";
      }
    }
    delivery.markDelivered(this.deps.now());
    this.deps.store.save(delivery);
    return { failed: false, retryable: false };
  }

  async announceUndelivered(delivery: Delivery): Promise<"thread" | "system" | "none"> {
    const at = this.deps.now();
    const text = replyText("E4001", at);
    try {
      const sent = await this.deps.platform.reply(this.context(delivery), text);
      if (!sent?.messageId)
        throw deliveryError("reply returned no messageId", { code: "no-message-id" });
      return "thread";
    } catch (error) {
      log("warn", "e4001-thread", errorMessage(error));
      try {
        await this.deps.notices.emit({
          head: messageText("E4001", at),
          group: SYSTEM_GROUP,
          botId: delivery.state.target.botId,
          at,
        });
        return "system";
      } catch (noticeError) {
        log("warn", "e4001-system", errorMessage(noticeError));
        return "none";
      }
    }
  }

  async replyNow(delivery: Delivery, text: string): Promise<string | null> {
    let failure: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        const sent = await this.deps.platform.reply(this.context(delivery), text);
        return sent?.messageId ? String(sent.messageId) : null;
      } catch (error) {
        failure = error;
        if (!isRetryable(error)) break;
        if (attempt < MAX_ATTEMPTS) await this.wait(attempt);
      }
    }
    throw failure;
  }

  due(nowMs: number): Delivery[] {
    return this.deps.store.due(nowMs);
  }

  save(delivery: Delivery): void {
    this.deps.store.save(delivery);
  }
}
