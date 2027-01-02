import { log } from "../../../../shared/log.ts";
import { errorCode, errorMessage } from "../../../../shared/errors.ts";
import { SYSTEM_GROUP } from "../../../../shared/consts.ts";
import { messageText, replyText } from "../../../domain/notices/replies.ts";
import type { NoticeService } from "../notices/service.ts";
import type { ReplyTarget } from "../../../../shared/messaging.ts";
import { now as clockNow, type Timers } from "../../../../shared/clock.ts";
import { deliveryError, isRetryable } from "../../../domain/delivery/errors.ts";
import {
  hashOf,
  mediaHash,
  planParts,
  retryPolicy as policyOf,
  type RenderedPart,
} from "../../../domain/delivery/plan.ts";
import { isQuietBody } from "../../../domain/delivery/rules.ts";
import type { Delivery, MediaPayload } from "../../../domain/delivery/model.ts";
import type { DeliveryRepository } from "../../ports/delivery.ts";
import type { ComposeSlackReply, SlackRenderedMessagePart } from "../../ports/slack.ts";
import type { DeliverSlackReply } from "../../ports/slack.ts";
import type { EditSlackMessage } from "../../ports/slack.ts";
import type { LocateSlackReply } from "../../ports/slack.ts";
import type { UploadSlackMedia } from "../../ports/slack.ts";
import { SLACK_CHUNK_LIMIT } from "../../ports/slack.ts";

const MAX_ATTEMPTS = 3;

export interface DeliveryOutcome {
  failed: boolean;
  retryable: boolean;
  quiet?: boolean;
}

export class DeliveryService {
  constructor(
    private readonly deliveryStore: DeliveryRepository,
    private readonly composeSlackReply: ComposeSlackReply,
    private readonly deliverSlackReply: DeliverSlackReply,
    private readonly editSlackMessage: EditSlackMessage,
    private readonly locateSlackReply: LocateSlackReply,
    private readonly uploadSlackMedia: UploadSlackMedia,
    private readonly notices: NoticeService,
    private readonly extractMedia: (text: string) => MediaPayload,
    private readonly timers: Timers,
    private readonly deliveryBackoff: number[],
  ) {}

  create(input: {
    turnId: string;
    target: Delivery["state"]["target"];
    content: string;
    state?: Delivery["state"]["state"];
  }): Delivery {
    const existing = this.deliveryStore.byTurn(input.turnId);
    if (existing) return existing;
    const now = clockNow();
    return this.deliveryStore.create({
      id: `delivery-${input.turnId}`,
      turnId: input.turnId,
      target: input.target,
      content: input.content,
      state: input.state ?? "pending",
      now,
    });
  }

  byTurn(turnId: string): Delivery | null {
    return this.deliveryStore.byTurn(turnId);
  }

  byId(id: string): Delivery | null {
    return this.deliveryStore.byId(id);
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
    const media = this.extractMedia(content);
    return media.files.length || media.invalid.length ? media : null;
  }

  retryPolicy(delivery: Delivery) {
    const media = this.mediaFor(delivery.state.content);
    let rendered: RenderedPart[] | undefined;
    try {
      rendered = this.composeSlackReply.parts(media ? media.text : delivery.state.content);
    } catch {
      rendered = undefined;
    }
    return policyOf(
      delivery.state.parts,
      delivery.state.content,
      media,
      SLACK_CHUNK_LIMIT,
      rendered,
    );
  }

  retryWindowLeft(delivery: Delivery): number {
    if (delivery.state.failedAt == null) return 0;
    const policy = this.retryPolicy(delivery);
    return policy.windowMs - (clockNow() - delivery.state.failedAt);
  }

  private async wait(attempt: number): Promise<void> {
    const ms = this.deliveryBackoff[Math.min(attempt - 1, this.deliveryBackoff.length - 1)] ?? 0;
    if (!ms) return;
    await new Promise<void>((resolve) => {
      this.timers.setTimeout(resolve, ms);
    });
  }

  private describeFailure(error: unknown): string {
    const message = error == null ? "reply-failed" : errorMessage(error);
    const code = errorCode(error);
    return code && !message.includes(String(code)) ? `${code}: ${message}` : message;
  }

  async deliver(id: string): Promise<DeliveryOutcome> {
    const delivery = this.deliveryStore.byId(id);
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
    const at = clockNow();
    if (failure) {
      const message = this.describeFailure(failure);
      delivery.state.failedAt ??= at;
      delivery.state.error = message;
      delivery.state.attempts += 1;
      delivery.state.updatedAt = at;
      this.deliveryStore.save(delivery);
      return { failed: true, retryable: isRetryable(failure) };
    }
    delivery.markDelivered(at);
    this.deliveryStore.save(delivery);
    return { failed: false, retryable: false };
  }

  private async deliverParts(delivery: Delivery, content: string): Promise<void> {
    const media = this.mediaFor(content);
    if (content == null && !media) return;
    const rendered = this.composeSlackReply.parts(media ? media.text : content);
    const plan = planParts({
      answer: media ? media.text : content,
      rendered,
      parts: delivery.state.parts,
      chunkLimit: SLACK_CHUNK_LIMIT,
      canEdit: true,
      media,
    });
    const ctx = this.context(delivery);
    for (const step of plan) {
      if (step.action === "skip") continue;
      try {
        if (step.action === "locate-or-send") {
          const located = await this.locateSlackReply.execute(ctx, {
            text: step.text,
            since: step.since,
          });
          if (located) {
            const at = clockNow();
            delivery.setPart({
              seq: step.seq,
              messageId: String(located),
              hash: step.hash ?? hashOf(step.text),
              sentAt: at,
              located: true,
            });
            this.deliveryStore.savePart(
              delivery.id,
              delivery.state.parts.find((p) => p.seq === step.seq)!,
            );
            delivery.state.updatedAt = at;
            this.deliveryStore.save(delivery);
            continue;
          }
        }
        if (step.kind === "media") {
          const posted = await this.uploadSlackMedia.execute(ctx, step.files);
          const at = clockNow();
          const part = {
            seq: step.seq,
            kind: "media",
            messageId: null,
            hash: step.hash,
            sentAt: at,
          };
          delivery.setPart(part);
          this.deliveryStore.savePart(delivery.id, part);
          if (posted?.degraded) delivery.state.error = "E4001";
          delivery.state.updatedAt = at;
          this.deliveryStore.save(delivery);
          continue;
        }
        if (step.action === "edit") {
          const ok = await this.editSlackMessage.execute(ctx, step.messageId ?? null, {
            text: step.text ?? "",
            blocks: (step.blocks ?? []) as SlackRenderedMessagePart["blocks"],
            hash: step.hash ?? hashOf(step.text ?? ""),
          });
          if (!ok) {
            log("warn", "edit-skip", delivery.state.turnId, step.seq);
            continue;
          }
          const at = clockNow();
          const part = {
            seq: step.seq,
            messageId: step.messageId ?? null,
            hash: step.hash ?? hashOf(step.text),
            sentAt: at,
          };
          delivery.setPart(part);
          this.deliveryStore.savePart(delivery.id, part);
          delivery.state.updatedAt = at;
          this.deliveryStore.save(delivery);
          continue;
        }
        const sent = await this.deliverSlackReply.execute(ctx, {
          text: step.text ?? "",
          blocks: (step.blocks ?? []) as SlackRenderedMessagePart["blocks"],
          hash: step.hash ?? hashOf(step.text ?? ""),
        });
        if (!sent?.messageId)
          throw deliveryError("reply returned no messageId", { code: "no-message-id" });
        const at = clockNow();
        const part = {
          seq: step.seq,
          messageId: String(sent.messageId),
          hash: step.hash ?? hashOf(step.text),
          sentAt: at,
        };
        delivery.setPart(part);
        this.deliveryStore.savePart(delivery.id, part);
        delivery.state.updatedAt = at;
        this.deliveryStore.save(delivery);
      } catch (error) {
        const at = clockNow();
        const prev = delivery.state.parts.find((part) => part.seq === step.seq);
        const part =
          step.action === "edit" && prev
            ? { ...prev, sentAt: at }
            : {
                seq: step.seq,
                messageId: null,
                hash: step.hash ?? hashOf(step.text ?? ""),
                sentAt: at,
                uncertainSince: prev?.uncertainSince ?? at,
              };
        delivery.setPart(part);
        this.deliveryStore.savePart(delivery.id, part);
        delivery.state.updatedAt = at;
        this.deliveryStore.save(delivery);
        throw error;
      }
    }
  }

  private async deliverNotice(delivery: Delivery): Promise<DeliveryOutcome> {
    const media = this.mediaFor(delivery.state.content);
    const text = (media ? media.text : delivery.state.content).trim();
    const files = media?.files ?? [];
    const at = clockNow();
    if (isQuietBody(text) && !files.length) {
      delivery.markQuiet(at);
      this.deliveryStore.save(delivery);
      return { failed: false, retryable: false, quiet: true };
    }
    let notice: Awaited<ReturnType<NoticeService["emit"]>> | null = null;
    let failure: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        notice = await this.notices.emit({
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
        delivery.state.failedAt ??= clockNow();
        delivery.state.updatedAt = clockNow();
        this.deliveryStore.save(delivery);
        if (attempt < MAX_ATTEMPTS) await this.wait(attempt);
      }
    }
    if (!notice) {
      const message = this.describeFailure(failure);
      delivery.markFailed(message, clockNow());
      this.deliveryStore.save(delivery);
      return { failed: true, retryable: isRetryable(failure) };
    }
    delivery.state.target.channel = delivery.state.target.channel ?? notice.channel;
    const part = {
      seq: 0,
      messageId: notice.messageId,
      hash: hashOf(text),
      sentAt: clockNow(),
    };
    delivery.setPart(part);
    this.deliveryStore.savePart(delivery.id, part);
    if (files.length) {
      try {
        const posted = await this.uploadSlackMedia.execute(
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
          sentAt: clockNow(),
        };
        delivery.setPart(mediaPart);
        this.deliveryStore.savePart(delivery.id, mediaPart);
        if (posted?.degraded) delivery.state.error = "E4001";
      } catch (error) {
        log("warn", "round-media", delivery.state.turnId, errorMessage(error));
        delivery.state.error = "E4001";
      }
    }
    delivery.markDelivered(clockNow());
    this.deliveryStore.save(delivery);
    return { failed: false, retryable: false };
  }

  async announceUndelivered(delivery: Delivery): Promise<"thread" | "system" | "none"> {
    const at = clockNow();
    const text = replyText("E4001", at);
    try {
      const sent = await this.deliverSlackReply.sendText(this.context(delivery), text);
      if (!sent?.messageId)
        throw deliveryError("reply returned no messageId", { code: "no-message-id" });
      return "thread";
    } catch (error) {
      log("warn", "e4001-thread", errorMessage(error));
      try {
        await this.notices.emit({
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
        const sent = await this.deliverSlackReply.sendText(this.context(delivery), text);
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
    return this.deliveryStore.due(nowMs);
  }

  save(delivery: Delivery): void {
    this.deliveryStore.save(delivery);
  }
}
