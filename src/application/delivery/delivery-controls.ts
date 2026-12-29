import { ctxOf } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { replyText } from "../../domain/replies.ts";
import type { JobRecord } from "../contracts/runtime.ts";
import { errorCode, errorMessage } from "../../domain/shared/errors.ts";
import type { DeliveryDeps } from "../contracts/delivery.ts";

export class DeliveryControls {
  constructor(
    private readonly deps: DeliveryDeps,
    private readonly hooks: { deliver: (job: JobRecord) => Promise<{ failed: boolean }> },
  ) {}

  redeliver = async ({
    job: jobId = null,
    key = "",
  }: { job?: string | null; key?: string | null } = {}) => {
    const { jobs } = this.deps.stores;
    const { latestJobFor } = this.deps.ops;
    const { isoNow } = this.deps.clock;
    key = String(key ?? "");
    const target = (jobId ? jobs.get(jobId) : null) ?? latestJobFor(String(key || jobId || ""));
    if (!target || !target.answer)
      return {
        rejected: "nothing-to-redeliver",
        job: target?.id ?? null,
        key: String(key || jobId || ""),
      };
    new Job(target).redeliver({ at: isoNow() });
    await this.hooks.deliver(target);
    const current = this.deps.stores.jobs.get(target.id) ?? target;
    if (current.status === "failed")
      return { rejected: "delivery-failed", job: target.id, key: target.key };
    return {
      job: target.id,
      key: target.key,
      outcome: current.status === "done" ? "delivered" : current.status,
    };
  };

  dropQueued = (key: string | null | undefined): string[] => {
    const { jobs } = this.deps.stores;
    const { isoNow } = this.deps.clock;
    const dropped: string[] = [];
    for (const job of jobs.list()) {
      if (!job || job.key !== key || job.status !== "queued") continue;
      new Job(job).cancel({ error: "stopped", at: isoNow() });
      jobs.save(job);
      dropped.push(job.id);
    }
    return dropped;
  };

  notRunningText = () => replyText("E1002", this.deps.clock.now());

  describeDeliveryFailure = (error: unknown): string => {
    const message = error == null ? "reply-failed" : errorMessage(error);
    const code = errorCode(error);
    return code && !message.includes(String(code)) ? `${code}: ${message}` : message;
  };

  mediaFor = (job: { answer?: string | null }) => {
    const media = this.deps.platform.mediaPort.extractMedia(job.answer ?? "");
    return media.files.length || media.invalid.length ? media : null;
  };

  conversationTarget = (
    key: string | null | undefined,
  ): { messageId: string; channel: string | null } | null => {
    const { convs, noticeRepo } = this.deps.stores;
    if (!key) return null;
    const entry = convs.get(key);
    if (entry?.messageId)
      return { messageId: String(entry.messageId), channel: entry.channel ?? null };
    const noticePrefix = "notice-";
    if (String(key).startsWith(noticePrefix)) {
      const messageId = noticeRepo.get(String(key).slice(noticePrefix.length))?.messageId;
      if (messageId) return { messageId: String(messageId), channel: entry?.channel ?? null };
    }
    return null;
  };

  deliveryTarget = (job: JobRecord): string | null => {
    const bound = job.inbound?.boundKey;
    if (!bound) return job.inbound?.replyTo ?? null;
    const recorded = this.conversationTarget(bound);
    if (recorded) return recorded.messageId;
    return this.deps.platform.adapter.resolveThread(bound);
  };

  sendContext = (job: JobRecord) => {
    const { convs } = this.deps.stores;
    const ctx = ctxOf(job);
    const bound = job.inbound?.boundKey ? this.conversationTarget(job.inbound.boundKey) : null;
    return {
      ...ctx,
      channel: ctx.channel ?? bound?.channel ?? convs.get(job.key)?.channel ?? null,
      replyTo: ctx.replyTo ?? this.deliveryTarget(job),
    };
  };
}
