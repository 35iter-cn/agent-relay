import type { InterruptFn, JobRecord, TurnInbound } from "../contracts/runtime.ts";
import type { Notice } from "../../domain/notices/types.ts";
import { messageText } from "../../domain/replies.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { roundStartedAt } from "../shared/job-labels.ts";
import type { AddressRepository } from "../contracts/persistence.ts";
import type { UnitOfWork } from "../contracts/unit-of-work.ts";
import { createTurnSteer } from "./inbound-steer.ts";
import { createTurnWorker, type TurnWorkerDeps } from "./turn-run.ts";

export interface TurnDeps extends Omit<TurnWorkerDeps, "probe" | "dropReceipts" | "drainInbox"> {
  addresses: AddressRepository;
  interrupt: InterruptFn;
  unitOfWork: UnitOfWork;
}

export function createTurn(input: TurnDeps) {
  const {
    addresses,
    attachments,
    unitOfWork,
    adapter,
    now,
    isoNow,
    instanceId,
    log,
    appendLog,
    notices,
    running,
    runtimeInbounds,
    workers,
    mapGet,
    backlogLimit,
    jobs,
    convs,
    seen,
    startProgress,
    pruneSeen,
  } = input;

  let backlogNotified = false;

  /**
   * A backlog is a circuit breaker, not a tuning knob: normal bursts never reach it.
   * The incident drops exactly one message and tells the system group once.
   */
  function guardBacklog(job: JobRecord): boolean {
    const pending = jobs.queuedCount();
    if (pending < backlogLimit) {
      backlogNotified = false;
      return false;
    }
    appendLog({ event: "queue-backlog", job: job.id, key: job.key, backlog: pending });
    if (!backlogNotified) {
      backlogNotified = true;
      const at = now();
      void notices
        .emit({ head: messageText("N4001", at), group: SYSTEM_GROUP, at })
        .catch((error) => log("warn", "queue-backlog-notice", errorMessage(error)));
    }
    return true;
  }

  const steer = createTurnSteer({
    adapter,
    addresses,
    attachments,
    log,
    appendLog: input.appendLog,
    isoNow,
    prompts: input.prompts,
    jobs,
    convs,
    seen,
    workers,
    mapGet,
    interrupt: input.interrupt,
    acceptJob,
    guardBacklog,
    startProgress,
    drainInbox: () => drainInbox(),
  });

  const worker = createTurnWorker({
    ...input,
    probe: steer.probe,
    dropReceipts: steer.dropReceipts,
    drainInbox: () => drainInbox(),
  });

  function startJob(job: JobRecord) {
    const entry = convs.get(job.key) ??
      convs.ensure(job.key, { session: job.session, rootText: job.inbound.rootText }) ?? {
        key: job.key,
        session: job.session ?? job.key,
      };
    {
      entry.channel = job.inbound.channel ?? entry.channel ?? null;
      entry.activeJob = job.id;
      convs.save(entry);
    }
    job.status = "running";
    job.instanceId = instanceId;
    delete job.retryAt;
    job.lease = { pid: null, startTicks: null, startedAt: now() };
    job.updatedAt = isoNow();
    jobs.save(job);
    running.add(job.id);
    worker
      .execute(job, entry)
      .catch((error) => {
        log("error", "execute", errorMessage(error));
        job.status = "failed";
        job.error = errorMessage(error);
        job.updatedAt = isoNow();
        jobs.save(job);
      })
      .finally(async () => {
        running.delete(job.id);
        job.elapsedMs = now() - roundStartedAt(job);
        if (entry?.activeJob === job.id) {
          entry.activeJob = null;
          convs.save(entry);
        }
        await steer.dropReceipts(job);
        job.updatedAt = isoNow();
        jobs.save(job);
        runtimeInbounds.delete(job.id);
        drainInbox();
      });
  }

  function drainInbox() {
    while (running.size < adapter.maxWorkers) {
      const pick = jobs.queued(now()).find((job) => {
        if (job.waitFor === "settled") return false;
        const retryAt = Date.parse(job.retryAt ?? "");
        if (Number.isFinite(retryAt) && retryAt > now()) return false;
        return !steer.keyIsBusy(job.key, job);
      });
      if (!pick) return;
      startJob(pick);
    }
  }

  async function handle(inbound: TurnInbound) {
    const known = seen.get(inbound.dedupeId);
    // A root notice's owner is already in threadSpeak (the adapter writes it when
    // posting). An explicit @ or a bot handoff must not inherit an older round key.
    const explicit = Array.isArray(inbound.mentioned) && inbound.mentioned.length > 0;
    const notice = inbound.relayed || explicit ? null : notices.match(inbound.replyIds ?? []);
    const existing = known ? jobs.get(known) : null;
    if (existing && !isFinished(existing)) {
      log("ignore", "duplicate-in-flight", existing.id);
      return "accepted";
    }
    if (known) {
      log("ignore", "duplicate", inbound.dedupeId);
      return "duplicate";
    }
    if (notice) return steer.handleNoticeReply(inbound, notice);
    if (await steer.replaceRunningTurn(inbound)) {
      // Fall through: the new message becomes its own round, and the worker is idle now.
    } else if (await steer.deliveredAsSteer(inbound)) return "steered";

    const job = acceptJob(inbound);
    // Guard before the probe: acceptJob and guardBacklog are synchronous, so no other
    // handler can run drainInbox and start this job before the backlog decision.
    if (guardBacklog(job)) {
      job.status = "failed";
      job.error = "queue-backlog";
      job.updatedAt = isoNow();
      jobs.save(job);
      seen.delete(inbound.dedupeId);
      return "backlog";
    }
    const live = mapGet(workers, inbound.key);
    const probed = live && !live.exited() ? await steer.probe(inbound.key) : { kind: "absent" };
    if (probed.kind === "busy") {
      job.waitFor = "settled";
      jobs.save(job);
    }
    startProgress(job);
    drainInbox();
    return "accepted";
  }

  function acceptJob(
    inbound: TurnInbound,
    { notice = null }: { notice?: Notice | null } = {},
    overrides: Record<string, unknown> = {},
  ) {
    const job = unitOfWork.run(() => {
      const created = jobs.build(inbound, isoNow, overrides);
      const added = jobs.add(created);
      const entry = convs.get(added.key) ??
        convs.ensure(added.key, { session: added.session, rootText: added.inbound.rootText }) ?? {
          key: added.key,
          session: added.session ?? added.key,
        };
      entry.lastMsgTs = added.createdAt;
      if (!entry.rootText) entry.rootText = added.inbound.rootText;
      if (notice) entry.noticeId = notice.id;
      convs.save(entry);
      pruneSeen();
      return added;
    });
    appendLog({
      event: "accepted",
      job: job.id,
      key: job.key,
      session: job.session,
      notice: notice?.id ?? null,
    });
    return job;
  }

  return {
    ...worker,
    ...steer,
    guardBacklog,
    startJob,
    drainInbox,
    handle,
    acceptJob,
  };
}
