import {
  DELIVERY_RETRY_INTERVAL_MS,
  DELIVERY_RETRY_WINDOW_MS,
  MEDIA_RETRY_INTERVAL_MS,
  MEDIA_RETRY_WINDOW_MS,
  deliveryError,
  hashOf,
  isRetryable,
  planParts,
} from "../domain/jobs/delivery.ts";
import { extractMedia } from "../infra/jobs/media.ts";
import { mediaHash } from "../domain/jobs/media.ts";
import { ctxOf } from "../domain/jobs/model.ts";
import { messageText, replyText } from "../domain/replies.ts";
import { roundTitle } from "../domain/loops/round.ts";
import { attachRoundThread } from "../infra/state/write.ts";
import { isoAt } from "../domain/shared/time.ts";
import { LOOP_GROUP, SYSTEM_GROUP } from "./consts.ts";

const MAX_DELIVERY_ATTEMPTS = 3;
const QUIET_WORD = "NOOP";
const QUIET_DECORATION = /[`*_~]/g;

export function createDelivery(rt: any) {
  const {
    state, save, flush, adapter, notices, log, appendLog, isoNow, now, persistJob, latestJobFor,
    lastDeliveredText, deliveryBackoff, botIdOfJob, clearProgress, keyIsBusy, db,
  } = rt;

  async function replyToJob(job: any, text: any) {
    if (!job) return false;
    try {
      flush();
      await adapter.reply(sendContext(job), text);
      return true;
    } catch (error: any) {
      log("error", "action-reply", String(error?.message ?? error));
      return false;
    }
  }

  async function redeliver({ job: jobId = null, key = "" } = {}) {
    const target = (jobId ? state.jobs[jobId] : null) ?? latestJobFor(String(key || jobId || ""));
    // nothing to do is a rejection, not a success: for the CLI, refused is the only honest channel.
    if (!target || !target.answer) return { rejected: "nothing-to-redeliver", job: target?.id ?? null, key: String(key || jobId || "") };
    target.status = "answered";
    target.error = undefined;
    target.deliveryAttempts = 0;
    target.updatedAt = isoNow();
    save();
    const status = await deliver(target);
    // deliver's terminal states are done / retrying / failed. Only done counts as delivered; failed is already a rejection,
    // and retrying must be told to the caller as-is, not read as "already redelivered".
    if (status === "failed") return { rejected: "delivery-failed", job: target.id, key: target.key };
    return { job: target.id, key: target.key, outcome: status === "done" ? "delivered" : status };
  }

  function dropQueued(key: any) {
    const dropped: any[] = [];
    for (const [id, job] of Object.entries(state.jobs) as [string, any][]) {
      if (!job || job.key !== key || job.status !== "queued") continue;
      job.status = "cancelled";
      job.error = "stopped";
      job.updatedAt = isoNow();
      persistJob(job);
      dropped.push(id);
    }
    if (dropped.length) state.inbox = state.inbox.filter((id: any) => !dropped.includes(id));
    if (dropped.length) save();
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
    const media = extractMedia(job.answer ?? "");
    return media.files.length || media.invalid.length ? media : null;
  }

  function conversationTarget(key: any) {
    if (!key) return null;
    const entry = state.convs[key];
    if (entry?.messageId) return { messageId: String(entry.messageId), channel: entry.channel ?? null };
    const noticePrefix = "notice-";
    if (String(key).startsWith(noticePrefix)) {
      const messageId = state.notices?.[String(key).slice(noticePrefix.length)]?.messageId;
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
      channel: ctx.channel ?? bound?.channel ?? state.convs?.[job.key]?.channel ?? null,
      replyTo: ctx.replyTo ?? deliveryTarget(job),
    };
  }

  async function deliverParts(job: any) {
    const media = mediaFor(job);
    if (job.answer == null && !media) return;
    const plan = planParts({ answer: media ? media.text : job.answer ?? "", parts: job.parts, chunkLimit: adapter.chunkLimit, canEdit: true, media });
    for (const step of plan) {
      if (step.action === "skip") continue;
      // Before any part touches the platform, the state that decided it is on disk — and
      // after the previous part was recorded, that record is on disk too.
      flush();
      try {
        if (step.action === "locate-or-send") {
          const located = await adapter.locateReply(sendContext(job), { text: step.text, since: step.since });
          if (located) {
            job.parts = [...job.parts.filter((part: any) => part.i !== step.i), { i: step.i, messageId: String(located), hash: hashOf(step.text), sentAt: isoNow(), located: true }];
            job.updatedAt = isoNow();
            save();
            appendLog({ event: "delivery-located", job: job.id, key: job.key, part: step.i, messageId: String(located) });
            continue;
          }
          appendLog({ event: "delivery-locate-missed", job: job.id, key: job.key, part: step.i });
        }
        if (step.kind === "media") {
          const posted = await adapter.postMedia(sendContext(job), step.files);
          job.parts = [...job.parts.filter((part: any) => part.i !== step.i), { i: step.i, kind: "media", messageId: null, hash: step.hash, sentAt: isoNow() }];
          if (posted?.degraded) {
            // The adapter already put the note in the thread; the log names what was lost.
            job.code = "E4001";
            appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
          }
        } else if (step.action === "edit") {
          const ok = await adapter.edit(sendContext(job), step.messageId, step.text);
          if (!ok) {
            log("warn", "edit-skip", job.id, step.i);
            continue;
          }
          job.parts = [...job.parts.filter((part: any) => part.i !== step.i), { i: step.i, messageId: step.messageId, hash: hashOf(step.text), sentAt: isoNow() }];
        } else {
          const sent = await adapter.reply(sendContext(job), step.text);
          if (!sent?.messageId) throw deliveryError("reply returned no messageId", { code: "no-message-id" });
          job.parts = [...job.parts.filter((part: any) => part.i !== step.i), { i: step.i, messageId: String(sent.messageId), hash: hashOf(step.text), sentAt: isoNow() }];
        }
        job.updatedAt = isoNow();
        save();
      } catch (error: any) {
        job.parts = [
          ...job.parts.filter((part: any) => part.i !== step.i),
          { i: step.i, messageId: null, hash: hashOf(step.text ?? ""), sentAt: isoNow(), uncertainSince: job.parts.find((part: any) => part.i === step.i)?.uncertainSince ?? now() },
        ];
        save();
        log("error", "reply", String(error?.message ?? error));
        throw error;
      }
    }
    return true;
  }

  async function deliver(job: any) {
    let failure = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        await deliverParts(job);
        failure = null;
        if (attempt > 1) appendLog({ event: "delivery-retried", job: job.id, key: job.key, attempts: attempt - 1 });
        break;
      } catch (error: any) {
        failure = error;
        job.deliveryAttempts = (job.deliveryAttempts ?? 0) + 1;
        job.deliveryFailedAt = job.deliveryFailedAt ?? isoNow();
        job.deliveryError = describeDeliveryFailure(error);
        save();
        appendLog({ event: "delivery-failed", code: "E4001", job: job.id, key: job.key, attempt, part: uncertainPartOf(job), scope: deliveryScope(job), retryable: isRetryable(error), error: String(error?.message ?? error) });
        if (!isRetryable(error)) break;
        if (attempt < MAX_DELIVERY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0));
      }
    }
    const failed = Boolean(failure);
    if (!failed) {
      job.deliveryAttempts = 0;
      job.deliveryFailedAt = undefined;
      job.deliveryError = undefined;
      job.deliveryRetryAt = undefined;
    }
    await clearProgress(job);
    if (failed && job.status === "answered") {
      const windowLeft = deliveryRetryWindowLeft(job);
      if (isRetryable(failure) && windowLeft > 0) {
        job.status = "retrying";
        job.deliveryRetryAt = isoAt(now() + Math.min(retryPolicy(job).intervalMs, windowLeft));
        appendLog({ event: "delivery-retry-scheduled", job: job.id, key: job.key, at: job.deliveryRetryAt });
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
    persistJob(job);
    save();
    return job.status;
  }

  function uncertainPartOf(job: any) {
    const uncertain = (job.parts ?? []).filter((part: any) => part.uncertainSince);
    return uncertain.length ? Math.max(...uncertain.map((part: any) => part.i)) : null;
  }

  // What is still missing: the reply body, its attachments, or both. Read from the same
  // plan the delivery runs, so the notice can never disagree with the attempt.
  function missingParts(job: any) {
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
    const kinds = new Set();
    for (const step of steps) {
      if (step.action === "skip") continue;
      kinds.add(step.kind === "media" ? "media" : "text");
    }
    return [...kinds];
  }

  // An attachment that fails is an upload that failed, not a connection that blipped: give
  // it a longer, slower window than the body, which is cheap to re-send.
  function retryPolicy(job: any) {
    const missing = missingParts(job);
    const mediaOnly = missing.length === 1 && missing[0] === "media";
    return mediaOnly
      ? { windowMs: MEDIA_RETRY_WINDOW_MS, intervalMs: MEDIA_RETRY_INTERVAL_MS }
      : { windowMs: DELIVERY_RETRY_WINDOW_MS, intervalMs: DELIVERY_RETRY_INTERVAL_MS };
  }

  function deliveryRetryWindowLeft(job: any) {
    const firstFailedAt = Date.parse(job.deliveryFailedAt ?? "");
    if (!Number.isFinite(firstFailedAt)) return 0;
    return retryPolicy(job).windowMs - (now() - firstFailedAt);
  }

  // E4001 goes into the conversation first; only a thread that cannot be reached
  // at all falls back to the system group.
  async function postUndelivered(job: any) {
    const at = now();
    const text = replyText("E4001", at);
    try {
      flush();
      const sent = await adapter.reply(sendContext(job), text);
      if (!sent?.messageId) throw deliveryError("reply returned no messageId", { code: "no-message-id" });
      job.code = "E4001";
      return "thread";
    } catch (error: any) {
      log("warn", "e4001-thread", String(error?.message ?? error));
      try {
        await notices.emit({ head: messageText("E4001", at), group: SYSTEM_GROUP, botId: botIdOfJob(job), at });
        job.code = "E4001";
        return "system";
      } catch (noticeError: any) {
        log("warn", "e4001-system", String(noticeError?.message ?? noticeError));
        job.code = "E4001";
        return "none";
      }
    }
  }

  function deliveryScope(job: any) {
    const missing = missingParts(job);
    if (missing.includes("media") && missing.includes("text")) return "both";
    return missing[0] ?? "text";
  }

  async function announceUndelivered(job: any) {
    const missing = missingParts(job);
    if (!missing.length) {
      appendLog({ event: "delivery-gave-up", code: "E4001", job: job.id, key: job.key, scope: "none", landed: "none", note: "nothing-missing" });
      return;
    }
    const landed = await postUndelivered(job);
    appendLog({ event: "delivery-gave-up", code: "E4001", job: job.id, key: job.key, scope: deliveryScope(job), landed, error: job.deliveryError ?? null });
  }

  async function replyNow(job: any, text: any) {
    let failure = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        await adapter.reply(sendContext(job), text);
        return;
      } catch (error: any) {
        failure = error;
        if (!isRetryable(error)) break;
        if (attempt < MAX_DELIVERY_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0));
        }
      }
    }
    throw failure;
  }

  async function sendAnswerSegment(job: any, segment: any, run: any) {
    const media = mediaFor({ answer: segment.text });
    const plan = planParts({ answer: media ? media.text : segment.text, parts: [], chunkLimit: adapter.chunkLimit, canEdit: false, media });
    try {
      let sent = 0;
      // The answer goes to the platform before the job records it (that is today's order);
      // whatever state the turn already decided on is on disk before the first frame.
      flush();
      for (const step of plan) {
        if (step.action === "skip") continue;
        if (step.kind === "media") await adapter.postMedia(sendContext(job), step.files);
        else await replyNow(job, step.text);
        sent += 1;
      }
      appendLog({ event: "answer-sent", job: job.id, key: job.key, index: segment.index, chars: segment.text.length, parts: sent });
      lastDeliveredText.set(job.key, segment.text);
    } catch (error: any) {
      run.undelivered.push(segment.text);
      appendLog({ event: "answer-failed", job: job.id, key: job.key, index: segment.index, error: String(error?.message ?? error) });
    }
  }

  async function deliverRoundMessage(job: any, segment: any, run: any, roundState: any) {
    const media = extractMedia(segment.text);
    const text = media.text.trim();
    const files = media.files;
    if (isQuietBody(text) && !files.length) {
      appendLog({ event: "answer-quiet", job: job.id, key: job.key, index: segment.index, chars: text.length });
      return;
    }
    if (roundState.posted) {
      const ctx = { channel: roundState.channel, replyTo: roundState.messageId, botId: botIdOfJob(job) };
      try {
        const sent = await adapter.reply(ctx, text);
        roundState.sent = true;
        if (files.length) await adapter.postMedia(ctx, files);
        job.parts = [...(job.parts ?? []), { i: (job.parts ?? []).length, messageId: sent?.messageId ?? null, hash: hashOf(text), sentAt: isoNow() }];
        appendLog({ event: "answer-sent", job: job.id, key: job.key, index: segment.index, chars: text.length, parts: 1 });
      } catch (error: any) {
        run.undelivered.push(segment.text);
        appendLog({ event: "answer-failed", job: job.id, key: job.key, index: segment.index, error: String(error?.message ?? error) });
      }
      return;
    }
    const loop = roundState.loop;
    let notice = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        notice = await notices.emit({
          head: roundTitle(loop, loop.round),
          text,
          group: LOOP_GROUP,
          botId: botIdOfJob(job),
        });
        break;
      } catch (error: any) {
        log("warn", "round-deliver", `attempt=${attempt}`, String(error?.message ?? error));
        job.deliveryAttempts = attempt;
        job.deliveryFailedAt = isoNow();
        if (attempt < MAX_DELIVERY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0));
      }
    }
    if (!notice) {
      run.undelivered.push(segment.text);
      appendLog({ event: "answer-failed", job: job.id, key: job.key, index: segment.index, error: "notice-failed" });
      return;
    }
    roundState.posted = true;
    roundState.sent = true;
    roundState.messageId = notice.messageId ? String(notice.messageId) : null;
    roundState.channel = notice.channel ? String(notice.channel) : null;
    job.noticeId = notice.id;
    job.parts = [{ i: 0, messageId: notice.messageId ?? null, hash: hashOf(text), sentAt: isoNow() }];
    const entry = state.convs[job.key];
    if (entry) {
      if (notice.messageId) entry.messageId = String(notice.messageId);
      if (notice.channel) entry.channel = String(notice.channel);
    }
    if (db && notice.messageId && loop) {
      attachRoundThread(db, { loopId: loop.id, round: loop.round, messageTs: notice.messageId, channel: job.inbound?.channel ?? null, at: now() });
    }
    persistJob(job);
    save();
    if (files.length) {
      const ctx = { channel: notice.channel ?? null, replyTo: notice.messageId ?? null, botId: botIdOfJob(job) };
      try {
        const posted = await adapter.postMedia(ctx, files);
        job.parts = [...job.parts, { i: 1, kind: "media", messageId: null, hash: mediaHash(files), sentAt: isoNow() }];
        if (posted?.degraded) {
          job.code = "E4001";
          appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
        }
      } catch (error: any) {
        log("warn", "round-media", job.id, String(error?.message ?? error));
        job.code = "E4001";
        appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
      }
    }
    appendLog({ event: "answer-sent", job: job.id, key: job.key, index: segment.index, chars: text.length, parts: 1 });
  }

  function isAnswerSegment(reason: any, text: any) {
    if (reason !== "stop" && reason !== "length") return false;
    return String(text ?? "").trim().length > 0;
  }

  function isQuietBody(text: any) {
    const body = String(text ?? "");
    if (!body.trim()) return true;
    return isQuietAnswer(body);
  }

  // The quiet word is a loop-round rule only: one message that is exactly this word,
  // whitespace and markdown decoration aside, is quiet in full; the word anywhere else
  // in a body is text. Conversation-category replies are never filtered on it. A blank
  // body is not "quiet" here; isQuietBody's blank check drops empty rounds.
  function isQuietAnswer(text: any) {
    const body = String(text ?? "").trim();
    if (!body) return false;
    return body.replace(QUIET_DECORATION, "").trim().toUpperCase() === QUIET_WORD;
  }

  async function settleRoundDelivery(job: any, delivered: any) {
    if (delivered) {
      if (job.status !== "failed") job.status = "done";
      job.answer = undefined;
      job.updatedAt = isoNow();
      persistJob(job);
      save();
      return job.status;
    }
    const entry = state.convs[job.key];
    const mainId = entry?.messageId ?? null;
    if (!mainId) return deliverRound(job);
    const answer = String(job.answer ?? "");
    const media = extractMedia(answer);
    const text = media.text.trim();
    const files = media.files;
    if (!text && !files.length) return deliverRound(job);
    const ctx = { channel: entry.channel ?? null, replyTo: mainId, botId: botIdOfJob(job) };
    let sent = null;
    try {
      if (text) sent = await adapter.reply(ctx, text);
      if (files.length) await adapter.postMedia(ctx, files);
      job.parts = [...(job.parts ?? []), { i: (job.parts ?? []).length, messageId: sent?.messageId ?? null, hash: hashOf(text || ""), sentAt: isoNow() }];
      appendLog({ event: "answer-sent", job: job.id, key: job.key, index: job.parts.length, chars: text.length, parts: 1 });
    } catch (error: any) {
      log("warn", "round-thread", job.id, String(error?.message ?? error));
      job.code = job.code ?? "E4001";
      appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "thread", landed: sent ? "thread" : "none" });
    }
    if (job.status !== "failed") job.status = "done";
    job.answer = undefined;
    job.updatedAt = isoNow();
    persistJob(job);
    save();
    return job.status;
  }

  async function deliverRound(job: any) {
    const answer = String(job.answer ?? "");
    const media = extractMedia(answer);
    const text = media.text.trim();
    const files = media.files;
    if (isQuietBody(text) && !files.length) {
      job.status = "done";
      job.noop = true;
      job.answer = undefined;
      job.updatedAt = isoNow();
      persistJob(job);
      save();
      appendLog({ event: "round-noop", job: job.id, key: job.key, bytes: Buffer.byteLength(text) });
      return job.status;
    }
    let notice = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        notice = await notices.emit({
          head: roundTitle(job.loop, job.loop.round),
          text,
          group: LOOP_GROUP,
          botId: botIdOfJob(job),
        });
        break;
      } catch (error: any) {
        log("warn", "round-deliver", `attempt=${attempt}`, String(error?.message ?? error));
        job.deliveryAttempts = attempt;
        job.deliveryFailedAt = isoNow();
        if (attempt < MAX_DELIVERY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0));
      }
    }
    if (!notice) {
      job.status = "failed";
      job.error = job.error ?? "reply-failed";
      job.updatedAt = isoNow();
      persistJob(job);
      save();
      return job.status;
    }
    job.noticeId = notice.id;
    job.parts = [{ i: 0, messageId: notice.messageId ?? null, hash: hashOf(text), sentAt: isoNow() }];
    const entry = state.convs[job.key];
    if (entry) {
      if (notice.messageId) entry.messageId = String(notice.messageId);
      if (notice.channel) entry.channel = String(notice.channel);
    }
    if (db && notice.messageId && job.loop) {
      attachRoundThread(db, { loopId: job.loop.id, round: job.loop.round, messageTs: notice.messageId, channel: job.inbound?.channel ?? null, at: now() });
    }
    if (files.length) {
      const ctx = { channel: notice.channel ?? null, replyTo: notice.messageId ?? null, botId: botIdOfJob(job) };
      try {
        const posted = await adapter.postMedia(ctx, files);
        job.parts = [...job.parts, { i: 1, kind: "media", messageId: null, hash: mediaHash(files), sentAt: isoNow() }];
        if (posted?.degraded) {
          job.code = "E4001";
          appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
        }
      } catch (error: any) {
        log("warn", "round-media", job.id, String(error?.message ?? error));
        job.code = "E4001";
        appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
      }
    }
    job.status = "done";
    job.answer = undefined;
    job.updatedAt = isoNow();
    persistJob(job);
    save();
    return job.status;
  }

  async function startDueDeliveries() {
    for (const job of Object.values(state.jobs ?? {}) as any[]) {
      if (job.status !== "retrying") continue;
      const due = Date.parse(job.deliveryRetryAt ?? "");
      if (Number.isFinite(due) && due > now()) continue;
      if (keyIsBusy(job.key, job)) continue;
      job.status = "answered";
      job.updatedAt = isoNow();
      save();
      await deliver(job);
      return 1;
    }
    return 0;
  }

  return {
    replyToJob, redeliver, dropQueued, notRunningText, describeDeliveryFailure, mediaFor,
    conversationTarget, deliveryTarget, sendContext, deliverParts, deliver, uncertainPartOf,
    missingParts, retryPolicy, deliveryRetryWindowLeft, postUndelivered, deliveryScope,
    announceUndelivered, replyNow, sendAnswerSegment, deliverRoundMessage, isAnswerSegment,
    isQuietBody, isQuietAnswer, settleRoundDelivery, deliverRound, startDueDeliveries,
  };
}