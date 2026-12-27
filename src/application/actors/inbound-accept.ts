import type { InterruptFn, JobRecord, TurnInbound } from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { roundStartedAt } from "../shared/job-labels.ts";
import { Job } from "../../domain/jobs/entity.ts";
import type { AddressRepository } from "../contracts/persistence.ts";
import type { UnitOfWork } from "../contracts/unit-of-work.ts";
import { makeTurnSteer, type SteerKind } from "./inbound-steer.ts";
import { makeTurnRunner, type TurnRunnerOps } from "./turn-run.ts";
import type { TurnWorkerDeps } from "./turn-deps.ts";
import type { JobService } from "../services/jobs.ts";
import type { ThreadService } from "../services/threads.ts";
import type { TurnAdmission } from "./admission.ts";

export interface TurnDeps extends Omit<TurnWorkerDeps, "probe" | "dropReceipts" | "drainInbox"> {
  addresses: AddressRepository;
  interrupt: InterruptFn;
  unitOfWork: UnitOfWork;
  jobService: JobService;
  threadService: ThreadService;
  admission: TurnAdmission;
  requestDrain: () => void;
}

export interface ActorTurnOps {
  handle(inbound: TurnInbound): Promise<string>;
  executeWorker(job: JobRecord): void;
  steerIntoRunning(
    inbound: TurnInbound,
    kind: SteerKind,
  ): Promise<{ job: string; outcome: string } | null>;
  probe(key: string): Promise<{ kind: string; pending: number }>;
  releaseWaiter(key: string): boolean;
  keyIsBusy(key: string, job?: JobRecord | null): boolean;
  dropReceipts(job: JobRecord): Promise<void>;
  runner(): TurnRunnerOps;
}

export function makeActorTurn(input: TurnDeps): ActorTurnOps {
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
    acceptJob: input.admission.acceptJob,
    guardBacklog: input.admission.guardBacklog,
    startProgress: input.startProgress,
    drainInbox: input.requestDrain,
  });

  const worker = makeTurnRunner({
    ...input,
    probe: steer.probe,
    dropReceipts: steer.dropReceipts,
    drainInbox: input.requestDrain,
  });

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

    const job = input.admission.acceptJob(inbound);
    if (input.admission.guardBacklog(job)) {
      input.jobService.fail(job, "queue-backlog");
      input.seen.delete(inbound.dedupeId);
      return "backlog";
    }
    const live = input.runtime.workerFor(inbound.key);
    const probed = live && !live.exited() ? await steer.probe(inbound.key) : { kind: "absent" };
    if (probed.kind === "busy") {
      new Job(job).holdForSettled();
      input.jobs.save(job);
    }
    input.startProgress(job);
    input.requestDrain();
    return "accepted";
  };

  const executeWorker = (job: JobRecord): void => {
    const entry = input.threadService.start(job);
    worker
      .execute(job, entry)
      .catch((error) => {
        input.log("error", "execute", errorMessage(error));
        input.jobService.fail(job, errorMessage(error));
      })
      .finally(async () => {
        input.runtime.unmarkRunning(job.id);
        const latest = input.jobs.get(job.id) ?? job;
        new Job(latest).finishElapsed({
          elapsedMs: input.now() - roundStartedAt(latest),
          at: input.isoNow(),
        });
        input.threadService.clearActive(entry, job.id);
        await steer.dropReceipts(latest);
        input.jobs.save(latest);
        input.runtime.clearInbound(job.id);
        input.requestDrain();
      });
  };

  return {
    handle,
    executeWorker,
    steerIntoRunning: steer.steerIntoRunning,
    probe: steer.probe,
    releaseWaiter: steer.releaseWaiter,
    keyIsBusy: steer.keyIsBusy,
    dropReceipts: steer.dropReceipts,
    runner: () => worker,
  };
}
