import { isConversationCategory, isFinished, kindOf } from "../../domain/jobs/model.ts";
import { messageText, replyText } from "../../domain/replies.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type { ConversationRecord, JobInboundRecord, JobRecord } from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { identifierLine } from "../shared/job-labels.ts";

export class TurnResultApplier {
  constructor(private readonly input: TurnWorkerDeps) {}

  applyWorkerResult = async (
    job: JobRecord,
    entry: ConversationRecord,
    inbound: JobInboundRecord,
    {
      code = null,
      raw = null,
      text = null,
      status,
      started,
      mode = "print",
      exit = 0,
      killed = false,
      delivered = false,
      handled = false,
    }: {
      code?: string | null;
      raw?: string | null;
      text?: string | null;
      status: JobRecord["status"];
      started: number;
      mode?: string;
      exit?: number | null;
      killed?: boolean;
      delivered?: boolean;
      handled?: boolean;
    },
  ): Promise<void> => {
    const {
      disarmStallTimer,
      mapDelete,
      children,
      notes,
      isoNow,
      jobs,
      appendLog,
      runtimeInbounds,
      now,
      clearProgress,
      notices,
      log,
      botIdOfJob,
      finishRound,
      roundTargetOf,
      settleRoundDelivery,
      deliver,
      deliverRound,
      dropReceipts,
    } = this.input;
    disarmStallTimer(inbound.key);
    mapDelete(children, inbound.key);
    notes.delete(job.id);
    const record = String(text ?? raw ?? "");
    if (isFinished(job)) {
      if (record) job.raw = record;
      job.updatedAt = isoNow();
      jobs.save(job);
      appendLog({
        event: "late-result-dropped",
        job: job.id,
        key: inbound.key,
        chars: record.length,
        status,
      });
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
    if (handled) {
      await clearProgress(job);
      job.answer = null;
      job.status = "done";
      job.lease = null;
      job.updatedAt = isoNow();
      jobs.save(job);
      appendLog({ event: "job-empty", job: job.id, key: inbound.key, quiet: false, handled: true });
      runtimeInbounds.delete(job.id);
      return;
    }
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
      jobs.save(job);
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
    jobs.save(job);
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
  };
}

export function createTurnResult(input: TurnWorkerDeps): TurnResultApplier {
  return new TurnResultApplier(input);
}
