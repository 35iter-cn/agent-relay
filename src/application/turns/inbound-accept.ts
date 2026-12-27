import { parseAt } from "../../domain/shared/time.ts";
import type { InterruptFn, JobRecord, TurnInbound } from "../contracts/runtime.ts";
import type { Notice } from "../../domain/notices/types.ts";
import { messageText } from "../../domain/replies.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { Thread } from "../../domain/threads/entity.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { roundStartedAt } from "../shared/job-labels.ts";
import type { AddressRepository } from "../contracts/persistence.ts";
import type { UnitOfWork } from "../contracts/unit-of-work.ts";
import { makeTurnSteer, type SteerKind } from "./inbound-steer.ts";
import { makeTurnRunner } from "./turn-run.ts";
import type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type { JobService } from "../services/jobs.ts";
import type { ThreadService } from "../services/threads.ts";

export interface TurnDeps extends Omit<TurnWorkerDeps, "probe" | "dropReceipts" | "drainInbox"> {
  addresses: AddressRepository;
  interrupt: InterruptFn;
  unitOfWork: UnitOfWork;
  jobService: JobService;
  threadService: ThreadService;
}

export interface TurnRuntimeOps {
  guardBacklog(job: JobRecord): boolean;
  startJob(job: JobRecord): void;
  drainInbox(): void;
  handle(inbound: TurnInbound): Promise<string>;
  acceptJob(
    inbound: TurnInbound,
    opts?: { notice?: Notice | null },
    overrides?: Record<string, unknown>,
  ): JobRecord;
  dropReceipts(job: JobRecord): Promise<unknown>;
  keyIsBusy(key: string, job?: JobRecord | null): boolean;
  probe(key: string): Promise<{ kind: string; pending: number }>;
  releaseWaiter(key: string): boolean;
  steerIntoRunning(inbound: TurnInbound, kind: SteerKind): Promise<{ job: string } | null>;
}

export function makeTurnRuntime(input: TurnDeps): TurnRuntimeOps {
  let backlogNotified = false;

  const guardBacklog = (job: JobRecord): boolean => {
    const pending = input.jobs.queuedCount();
    if (pending < input.backlogLimit) {
      backlogNotified = false;
      return false;
    }
    input.appendLog({ event: "queue-backlog", job: job.id, key: job.key, backlog: pending });
    if (!backlogNotified) {
      backlogNotified = true;
      void input.notices
        .emit({ head: messageText("N4001", input.now()), group: SYSTEM_GROUP, at: input.now() })
        .catch((error) => input.log("warn", "queue-backlog-notice", errorMessage(error)));
    }
    return true;
  };

  const acceptJob = (
    inbound: TurnInbound,
    { notice = null }: { notice?: Notice | null } = {},
    overrides: Record<string, unknown> = {},
  ): JobRecord => {
    const job = input.unitOfWork.run(() => {
      const created = input.jobs.build(inbound, input.isoNow, overrides);
      const added = input.jobs.add(created);
      const entry = input.convs.get(added.key) ??
        input.convs.ensure(added.key, {
          session: added.session,
          rootText: added.inbound.rootText,
        }) ?? { key: added.key, session: added.session ?? added.key };
      new Thread(entry).touch({
        at: added.createdAt,
        rootText: entry.rootText || added.inbound.rootText,
      });
      if (notice) new Thread(entry).setNoticeId(notice.id);
      input.convs.save(entry);
      input.pruneSeen();
      return added;
    });
    input.appendLog({
      event: "accepted",
      job: job.id,
      key: job.key,
      session: job.session,
      notice: notice?.id ?? null,
    });
    return job;
  };

  const steer = makeTurnSteer({
    adapter: input.adapter,
    addresses: input.addresses,
    attachments: input.attachments,
    log: input.log,
    appendLog: input.appendLog,
    isoNow: input.isoNow,
    prompts: input.prompts,
    jobs: input.jobs,
    convs: input.convs,
    seen: input.seen,
    runtime: input.runtime,
    interrupt: input.interrupt,
    acceptJob,
    guardBacklog,
    startProgress: input.startProgress,
    drainInbox: () => drainInbox(),
  });

  const worker = makeTurnRunner({
    ...input,
    probe: steer.probe,
    dropReceipts: steer.dropReceipts,
    drainInbox: () => drainInbox(),
  });

  function startJob(job: JobRecord): void {
    const entry = input.threadService.start(job);
    input.jobService.start(job, input.instanceId, input.now());
    input.runtime.markRunning(job.id);
    worker
      .execute(job, entry)
      .catch((error) => {
        input.log("error", "execute", errorMessage(error));
        input.jobService.fail(job, errorMessage(error));
      })
      .finally(async () => {
        input.runtime.unmarkRunning(job.id);
        const latest = input.jobs.get(job.id) ?? job;
        latest.elapsedMs = input.now() - roundStartedAt(latest);
        input.threadService.clearActive(entry, job.id);
        await steer.dropReceipts(job);
        latest.updatedAt = input.isoNow();
        input.jobs.save(latest);
        input.runtime.clearInbound(job.id);
        drainInbox();
      });
  }

  function drainInbox(): void {
    while (input.runtime.runningCount() < input.adapter.maxWorkers) {
      const pick = input.jobs.queued(input.now()).find((job) => {
        if (job.waitFor === "settled") return false;
        const retryAt = parseAt(job.retryAt);
        if (retryAt != null && retryAt > input.now()) return false;
        return !steer.keyIsBusy(job.key, job);
      });
      if (!pick) return;
      startJob(pick);
    }
  }

  const handle = async (inbound: TurnInbound): Promise<string> => {
    const known = input.seen.get(inbound.dedupeId);
    const explicit = Array.isArray(inbound.mentioned) && inbound.mentioned.length > 0;
    const notice = inbound.relayed || explicit ? null : input.notices.match(inbound.replyIds ?? []);
    const existing = known ? input.jobs.get(known) : null;
    if (existing && !isFinished(existing)) {
      input.log("ignore", "duplicate-in-flight", existing.id);
      return "accepted";
    }
    if (known) {
      input.log("ignore", "duplicate", inbound.dedupeId);
      return "duplicate";
    }
    if (notice) return steer.handleNoticeReply(inbound, notice);
    if (await steer.replaceRunningTurn(inbound)) {
    } else if (await steer.deliveredAsSteer(inbound)) return "steered";

    const job = acceptJob(inbound);
    if (guardBacklog(job)) {
      input.jobService.fail(job, "queue-backlog");
      input.seen.delete(inbound.dedupeId);
      return "backlog";
    }
    const live = input.runtime.workerFor(inbound.key);
    const probed = live && !live.exited() ? await steer.probe(inbound.key) : { kind: "absent" };
    if (probed.kind === "busy") {
      job.waitFor = "settled";
      input.jobs.save(job);
    }
    input.startProgress(job);
    drainInbox();
    return "accepted";
  };

  return {
    guardBacklog,
    startJob,
    drainInbox,
    handle,
    acceptJob,
    dropReceipts: steer.dropReceipts,
    keyIsBusy: steer.keyIsBusy,
    probe: steer.probe,
    releaseWaiter: steer.releaseWaiter,
    steerIntoRunning: steer.steerIntoRunning,
  };
}
