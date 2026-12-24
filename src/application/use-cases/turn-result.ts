import type { ApplicationServices } from "../contracts/services.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { INTERACTION_REQUEST } from "../contracts/workers.ts";
import { createJob, isConversationCategory, isFinished, kindOf } from "../../domain/jobs/model.ts";
import { messageText, replyText } from "../../domain/replies.ts";
import { CONVERSATION_RELOAD_IDLE_MS, NARRATION_MIN_CHARS } from "../../application/shared/limits.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { ASK_DECLINE_LIMIT, SYSTEM_GROUP } from "../shared/consts.ts";
import { isBusyError, isEmptyTurn, mayRetryEmpty } from "./turn-rules.ts";
import { createTurnPrompt } from "./turn-prompt.ts";
import type { TurnWorkerDeps } from "./turn-run.ts";
import type { ConversationRecord, JobInboundRecord, JobRecord } from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export function createTurnResult(input: TurnWorkerDeps) {
  const { services, now, log, notices, isoNow, appendLog, botIdOfJob, children, notes, runtimeInbounds, clearProgress, clearTurnWaiting, deliver, deliverRound, disarmStallTimer, dropReceipts, finishRound, identifierLine, mapDelete, roundTargetOf, settleRoundDelivery } = input;

async function applyWorkerResult(
  job: JobRecord,
  entry: ConversationRecord,
  inbound: JobInboundRecord,
  { code = null, raw = null, text = null, status, started, mode = "print", exit = 0, killed = false, delivered = false, handled = false }: { code?: string | null; raw?: string | null; text?: string | null; status: JobRecord["status"]; started: number; mode?: string; exit?: number | null; killed?: boolean; delivered?: boolean; handled?: boolean },
): Promise<void> {
  disarmStallTimer(inbound.key);
  mapDelete(children, inbound.key);
  notes.delete(job.id);
  // A turn that was stopped on purpose still settles: its unfinished text must not be
  // posted as an answer, and the interrupted status must not be overwritten. Keep the
  // text for the record only.
  const record = String(text ?? raw ?? "");
  if (isFinished(job)) {
    if (record) job.raw = record;
    job.updatedAt = isoNow();
    appendLog({ event: "late-result-dropped", job: job.id, key: inbound.key, chars: record.length, status });
    runtimeInbounds.delete(job.id);
    return;
  }
  appendLog({
    event: "done",
    job: job.id,
    key: inbound.key,
    session: entry.session,
    code,
    exit,
    killed,
    elapsedMs: now() - started,
    mode,
    ...(handled ? { handled: true } : {}),
  });
  // A pi extension command answers through its own output; the round is simply done.
  if (handled) {
    await clearProgress(job);
    job.answer = null;
    job.status = "done";
    job.lease = null;
    job.updatedAt = isoNow();
    appendLog({ event: "job-empty", job: job.id, key: inbound.key, quiet: false, handled: true });
    runtimeInbounds.delete(job.id);
    return;
  }
  // A terminated loop round has no result to deliver: it becomes one E5002 in the
  // system group, and the loop channel stays empty for that round.
  if (kindOf(job) === "loop" && code) {
    await clearProgress(job);
    job.answer = null;
    job.raw = record || job.raw || null;
    job.code = code;
    job.status = status;
    job.lease = null;
    job.loopOutput = null;
    job.loopRoundStatus = status;
    job.updatedAt = isoNow();
    try {
      const at = now();
      await notices.emit({
        head: messageText(code, at),
        text: identifierLine(job),
        group: SYSTEM_GROUP,
        botId: botIdOfJob(job),
        at,
      });
    } catch (error) {
      log("warn", "round-terminated-notice", errorMessage(error));
    }
    runtimeInbounds.delete(job.id);
    await finishRound(job);
    return;
  }
  job.answer = code ? replyText(code, now()) : text;
  job.raw = record || null;
  if (code) job.code = code;
  job.status = status;
  job.lease = null;
  job.updatedAt = isoNow();
  if (kindOf(job) === "loop") {
    job.loopOutput = text;
    job.loopRoundStatus = status;
  }
  if (roundTargetOf(job)) await settleRoundDelivery(job, delivered);
  else if (isConversationCategory(job)) await deliver(job);
  else await deliverRound(job);
  await dropReceipts(job);
  if (kindOf(job) === "loop") await finishRound(job);
  runtimeInbounds.delete(job.id);
}

  return { applyWorkerResult };
}
