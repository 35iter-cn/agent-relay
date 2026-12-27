import { log } from "../shared/log.ts";
import type { TurnWorkerDeps } from "./turn-deps.ts";
import type {
  InteractionRecord,
  JobInboundRecord,
  JobRecord,
  PendingSteer,
  WorkerHandle,
} from "../contracts/runtime.ts";
import { ASK_DECLINE_LIMIT } from "../shared/consts.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { Thread } from "../../domain/threads/entity.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const DEFER_RETRY_MS = 30_000;

export class TurnInteraction {
  constructor(private readonly input: TurnWorkerDeps) {}

  noteInteractionRequest = async (
    passed: JobRecord,
    key: string,
    record: InteractionRecord,
  ): Promise<number> => {
    const { runtime } = this.input.flow;
    const { appendLog, prompts } = this.input.platform;
    const { isoNow } = this.input.clock;
    const job = this.input.stores.jobs.get(String(passed.id)) ?? passed;
    const worker = runtime.childFor(key);
    const n = new Job(job).recordAskDecline(isoNow());
    this.input.stores.jobs.save(job);
    let steered = null;
    if (n >= ASK_DECLINE_LIMIT) {
      runtime.setNote(job.id, "E3002");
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
      new Job(job).requestAskRestart();
      this.input.stores.jobs.save(job);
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

  deferJob = (passed: JobRecord) => {
    const { now, isoNow } = this.input.clock;
    const { jobs, convs } = this.input.stores;
    const { appendLog } = this.input.platform;
    const { drainInbox } = this.input.flow;
    const job = jobs.get(String(passed.id)) ?? passed;
    new Job(job).defer({ retryAt: isoAt(now() + DEFER_RETRY_MS), at: isoNow() });
    jobs.save(job);
    const entry = convs.get(job.key);
    if (entry?.activeJob === job.id) {
      new Thread(entry).setActiveJob(null);
      convs.save(entry);
    }
    appendLog({
      event: "deferred",
      job: job.id,
      key: job.key,
      attempts: job.attempts,
      retryAt: job.retryAt,
    });
    this.input.clock.timers.setTimeout(drainInbox, DEFER_RETRY_MS).unref?.();
    return job;
  };

  drainUnconsumedSteers = async (passed: JobRecord, worker: WorkerHandle): Promise<void> => {
    const { steers, jobs } = this.input.stores;
    const { appendLog } = this.input.platform;
    const { dropReceipts, drainInbox } = this.input.flow;
    const { isoNow } = this.input.clock;
    const job = jobs.get(String(passed.id)) ?? passed;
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
