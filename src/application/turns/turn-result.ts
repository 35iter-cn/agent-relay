import { isConversationCategory, isFinished, kindOf } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { messageText, replyText } from "../../domain/replies.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type { ConversationRecord } from "../../domain/threads/types.ts";
import type { JobInboundRecord, JobRecord } from "../contracts/runtime.ts";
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
      error = null,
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
      error?: string | null;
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
      new Job(job).markDelivered({ at: isoNow(), answer: null });
      jobs.save(job);
      appendLog({ event: "job-empty", job: job.id, key: inbound.key, quiet: false, handled: true });
      runtimeInbounds.delete(job.id);
      return;
    }
    if (kindOf(job) === "loop" && code) {
      await clearProgress(job);
      new Job(job).endRound({ status, code, raw: record || job.raw || null, at: isoNow() });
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
    new Job(job).applyResult({
      status,
      answer: code ? replyText(code, now()) : text,
      raw: record || null,
      ...(code ? { code } : {}),
      loop: kindOf(job) === "loop" ? { output: text, roundStatus: status } : undefined,
      ...(error !== null ? { error } : {}),
      at: isoNow(),
    });
    jobs.save(job);
    if (roundTargetOf(job)) await settleRoundDelivery(job, delivered);
    else if (isConversationCategory(job)) await deliver(job);
    else await deliverRound(job);
    await dropReceipts(job);
    if (kindOf(job) === "loop") await finishRound(job);
    runtimeInbounds.delete(job.id);
  };
}
