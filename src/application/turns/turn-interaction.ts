import type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type {
  InteractionRecord,
  JobInboundRecord,
  JobRecord,
  PendingSteer,
  WorkerHandle,
} from "../contracts/runtime.ts";
import { ASK_DECLINE_LIMIT } from "../shared/consts.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const DEFER_RETRY_MS = 30_000;

export class TurnInteraction {
  constructor(private readonly input: TurnWorkerDeps) {}

  noteInteractionRequest = async (
    job: JobRecord,
    key: string,
    record: InteractionRecord,
  ): Promise<number> => {
    const { mapGet, children, notes, appendLog, isoNow, prompts, log } = this.input;
    const worker = mapGet(children, key);
    const n = Number(job.askDeclines ?? 0) + 1;
    job.askDeclines = n;
    job.askDeclinedAt = isoNow();
    job.updatedAt = job.askDeclinedAt;
    this.input.jobs.save(job);
    let steered = null;
    if (n >= ASK_DECLINE_LIMIT) {
      notes.set(job.id, "E3002");
      appendLog({ event: "ask-limit", job: job.id, key, n });
      try {
        await worker?.abort?.();
      } catch (error) {
        log("warn", "ask-abort", errorMessage(error));
      }
    } else if (worker?.steerMode === "native") {
      try {
        steered = (await worker.steer({ text: prompts.message("ask-unavailable.md") })) ?? null;
      } catch (error) {
        log("warn", "ask-steer", errorMessage(error));
      }
    } else {
      job.askRestart = true;
      this.input.jobs.save(job);
      try {
        await worker?.abort?.();
      } catch (error) {
        log("warn", "ask-abort", errorMessage(error));
      }
    }
    appendLog({
      event: "ask-declined",
      job: job.id,
      key,
      harness: worker?.kind ?? null,
      method: record.method ?? null,
      toolCallId: record.toolCallId ?? null,
      outcome: record.declinedWith ?? null,
      steer: steered,
      restart: job.askRestart === true,
      n,
    });
    return n;
  };

  deferJob = (job: JobRecord) => {
    const { now, isoNow, jobs, convs, appendLog, drainInbox } = this.input;
    job.status = "queued";
    delete job.waitFor;
    job.attempts = Number(job.attempts ?? 0) + 1;
    job.retryAt = isoAt(now() + DEFER_RETRY_MS);
    job.lease = null;
    job.updatedAt = isoNow();
    jobs.save(job);
    const entry = convs.get(job.key);
    if (entry?.activeJob === job.id) {
      entry.activeJob = null;
      convs.save(entry);
    }
    appendLog({
      event: "deferred",
      job: job.id,
      key: job.key,
      attempts: job.attempts,
      retryAt: job.retryAt,
    });
    setTimeout(drainInbox, DEFER_RETRY_MS).unref?.();
    return job;
  };

  drainUnconsumedSteers = async (job: JobRecord, worker: WorkerHandle): Promise<void> => {
    const { steers, log, dropReceipts, isoNow, jobs, appendLog, drainInbox } = this.input;
    const pending = steers.pendingSteers(job.id);
    if (!pending.length) return;
    const markTaken = () => {
      steers.consumeSteers(
        job.id,
        pending.map((steer: PendingSteer) => steer.seq),
      );
      for (const steer of job.steers ?? []) steer.consumed = true;
    };
    let snapshot = null;
    try {
      snapshot = await worker.state();
    } catch (error) {
      log("warn", "steer-state", errorMessage(error));
    }
    if (!snapshot || !snapshot.pendingMessageCount) {
      markTaken();
      return;
    }
    try {
      await worker.command?.("clear_queue");
    } catch (error) {
      log("warn", "steer-clear", errorMessage(error));
    }
    markTaken();
    await dropReceipts(job);
    const text = pending
      .map((steer: PendingSteer) => steer.text)
      .filter(Boolean)
      .join("\n\n");
    const messageId =
      pending
        .map((steer: PendingSteer) => steer.messageId)
        .filter(Boolean)
        .at(-1) ??
      job.inbound?.messageId ??
      null;
    if (!text) return;
    const inbound: JobInboundRecord = {
      ...job.inbound,
      key: job.key,
      session: job.session,
      noticeId: null,
      dedupeId: `steer-resend-${job.id}-${pending.length}`,
      text,
      rootText: job.inbound?.rootText ?? text,
      messageId,
      attachments: [],
    };
    const created = jobs.build(inbound, isoNow, { auto: "steer-resend" });
    const next = jobs.add(created);
    appendLog({ event: "steer-resend", job: next.id, from: job.id, key: job.key });
    drainInbox();
  };
}

export function createTurnInteraction(input: TurnWorkerDeps): TurnInteraction {
  return new TurnInteraction(input);
}
