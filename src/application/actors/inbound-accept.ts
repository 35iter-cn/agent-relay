import { log } from "../shared/log.ts";
import type { InterruptFn, JobRecord, TurnInbound } from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { roundStartedAt } from "../shared/job-labels.ts";
import { Job } from "../../domain/jobs/entity.ts";
import type { AddressRepository } from "../contracts/persistence.ts";
import type { UnitOfWork } from "../contracts/unit-of-work.ts";
import { makeTurnSteer, type SteerKind } from "./inbound-steer.ts";
import { makeTurnRunner, type TurnRunnerOps } from "./turn-run.ts";
import type {
  TurnClockDeps,
  TurnDeliveryDeps,
  TurnFlowDeps,
  TurnLifecycleDeps,
  TurnPlatformDeps,
  TurnRulesDeps,
  TurnStoreDeps,
} from "./turn-deps.ts";
import type { JobService } from "../services/jobs.ts";
import type { ThreadService } from "../services/threads.ts";
import type { TurnAdmission } from "./admission.ts";

export interface TurnBindings {
  addresses: AddressRepository;
  interrupt: InterruptFn;
  unitOfWork: UnitOfWork;
  jobService: JobService;
  threadService: ThreadService;
  admission: TurnAdmission;
  requestDrain: () => void;
}

export interface TurnDeps {
  clock: TurnClockDeps;
  stores: TurnStoreDeps;
  flow: Omit<TurnFlowDeps, "probe" | "dropReceipts" | "drainInbox">;
  lifecycle: TurnLifecycleDeps;
  delivery: TurnDeliveryDeps;
  platform: TurnPlatformDeps;
  rules: TurnRulesDeps;
  bindings: TurnBindings;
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
    clock: { isoNow: input.clock.isoNow, now: input.clock.now },
    stores: {
      jobs: input.stores.jobs,
      convs: input.stores.convs,
      seen: input.stores.seen,
      runtime: input.flow.runtime,
    },
    fns: {
      acceptJob: input.bindings.admission.acceptJob,
      guardBacklog: input.bindings.admission.guardBacklog,
      interrupt: input.bindings.interrupt,
      drainInbox: input.bindings.requestDrain,
      startProgress: input.flow.startProgress,
      clearProgress: input.flow.clearProgress,
    },
    platform: {
      adapter: input.platform.adapter,
      addresses: input.bindings.addresses,
      attachments: input.platform.attachments,
      prompts: input.platform.prompts,
      appendLog: input.platform.appendLog,
    },
  });

  const worker = makeTurnRunner({
    clock: input.clock,
    stores: input.stores,
    flow: {
      emitResult: input.flow.emitResult,
      drainInbox: input.bindings.requestDrain,
      probe: steer.probe,
      startProgress: input.flow.startProgress,
      hasProgress: input.flow.hasProgress,
      clearProgress: input.flow.clearProgress,
      dropReceipts: steer.dropReceipts,
      runtime: input.flow.runtime,
      markTurnStarted: input.flow.markTurnStarted,
      markTurnWaiting: input.flow.markTurnWaiting,
    },
    lifecycle: input.lifecycle,
    delivery: input.delivery,
    platform: input.platform,
    rules: input.rules,
  });

  const handle = async (inbound: TurnInbound): Promise<string> => {
    const known = input.stores.seen.get(inbound.dedupeId);
    const explicit = Array.isArray(inbound.mentioned) && inbound.mentioned.length > 0;
    const notice =
      inbound.relayed || explicit ? null : input.platform.notices.match(inbound.replyIds ?? []);
    const existing = known ? input.stores.jobs.get(known) : null;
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
    } else if (await steer.deliveredAsSteer(inbound)) return "steered";

    const job = input.bindings.admission.acceptJob(inbound);
    if (input.bindings.admission.guardBacklog(job)) {
      input.bindings.jobService.fail(job, "queue-backlog");
      input.stores.seen.delete(inbound.dedupeId);
      return "backlog";
    }
    const live = input.flow.runtime.workerFor(inbound.key);
    const probed = live && !live.exited() ? await steer.probe(inbound.key) : { kind: "absent" };
    if (probed.kind === "busy") {
      new Job(job).holdForSettled();
      input.stores.jobs.save(job);
    }
    input.flow.startProgress(job);
    input.bindings.requestDrain();
    return "accepted";
  };

  const executeWorker = (job: JobRecord): void => {
    const entry = input.bindings.threadService.start(job);
    worker
      .execute(job, entry)
      .catch((error) => {
        log("error", "execute", errorMessage(error));
        input.bindings.jobService.fail(job, errorMessage(error));
      })
      .finally(async () => {
        input.flow.runtime.unmarkRunning(job.id);
        const latest = input.stores.jobs.get(job.id) ?? job;
        new Job(latest).finishElapsed({
          elapsedMs: input.clock.now() - roundStartedAt(latest),
          at: input.clock.isoNow(),
        });
        input.bindings.threadService.clearActive(entry, job.id);
        await steer.dropReceipts(latest);
        input.stores.jobs.save(latest);
        input.flow.runtime.clearInbound(job.id);
        input.bindings.requestDrain();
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
