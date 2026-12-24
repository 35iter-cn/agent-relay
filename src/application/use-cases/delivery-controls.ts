import { ctxOf } from "../../domain/jobs/model.ts";
import { replyText } from "../../domain/replies.ts";
import type { DeliveryDeps } from "./delivery-deliver.ts";

export function createDeliveryControls(deps: DeliveryDeps, hooks: { deliver: (job: any) => Promise<any> }) {
  const { services, adapter, convs, noticeRepo, jobs, latestJobFor, isoNow, now } = deps;

async function redeliver({ job: jobId = null, key = "" } = {}) {
  const target = (jobId ? jobs.get(jobId) : null) ?? latestJobFor(String(key || jobId || ""));
  // nothing to do is a rejection, not a success: for the CLI, refused is the only honest channel.
  if (!target || !target.answer) return { rejected: "nothing-to-redeliver", job: target?.id ?? null, key: String(key || jobId || "") };
  target.status = "answered";
  target.error = null;
  target.deliveryAttempts = 0;
  target.updatedAt = isoNow();
  const status = await hooks.deliver(target);
  // deliver's terminal states are done / retrying / failed. Only done counts as delivered; failed is already a rejection,
  // and retrying must be told to the caller as-is, not read as "already redelivered".
  if (status === "failed") return { rejected: "delivery-failed", job: target.id, key: target.key };
  return { job: target.id, key: target.key, outcome: status === "done" ? "delivered" : status };
}

function dropQueued(key: any) {
  const dropped: any[] = [];
  for (const job of jobs.list()) {
    if (!job || job.key !== key || job.status !== "queued") continue;
    job.status = "cancelled";
    job.error = "stopped";
    job.updatedAt = isoNow();
    dropped.push(job.id);
  }
  return dropped;
}

function notRunningText() {
  return replyText("E1002", now());
}

function describeDeliveryFailure(error: any) {
  const message = String(error?.message ?? error ?? "reply-failed");
  return error?.code && !message.includes(String(error.code)) ? `${error.code}: ${message}` : message;
}

function mediaFor(job: any) {
  const media = services.extractMedia(job.answer ?? "");
  return media.files.length || media.invalid.length ? media : null;
}

function conversationTarget(key: any) {
  if (!key) return null;
  const entry = convs.get(key);
  if (entry?.messageId) return { messageId: String(entry.messageId), channel: entry.channel ?? null };
  const noticePrefix = "notice-";
  if (String(key).startsWith(noticePrefix)) {
    const messageId = noticeRepo.get(String(key).slice(noticePrefix.length))?.messageId;
    if (messageId) return { messageId: String(messageId), channel: entry?.channel ?? null };
  }
  return null;
}

function deliveryTarget(job: any) {
  const bound = job.inbound?.boundKey;
  if (!bound) return job.inbound?.replyTo ?? null;
  const recorded = conversationTarget(bound);
  if (recorded) return recorded.messageId;
  return adapter.resolveThread(bound);
}

function sendContext(job: any) {
  const ctx = ctxOf(job);
  const bound = job.inbound?.boundKey ? conversationTarget(job.inbound.boundKey) : null;
  return {
    ...ctx,
    channel: ctx.channel ?? bound?.channel ?? convs.get(job.key)?.channel ?? null,
    replyTo: ctx.replyTo ?? deliveryTarget(job),
  };
}

  return { redeliver, dropQueued, notRunningText, describeDeliveryFailure, mediaFor, conversationTarget, deliveryTarget, sendContext };
}
