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
import { createTurnWorker } from "./turn-run.ts";
import type { TurnWorkerDeps } from "../contracts/turn-deps.ts";

export interface TurnDeps extends Omit<TurnWorkerDeps, "probe" | "dropReceipts" | "drainInbox"> {
  addresses: AddressRepository;
  interrupt: InterruptFn;
  unitOfWork: UnitOfWork;
}

export class TurnRuntime {
  private readonly input: TurnDeps;
  private readonly steer: ReturnType<typeof createTurnSteer>;
  private readonly worker: ReturnType<typeof createTurnWorker>;
  private backlogNotified = false;

  constructor(input: TurnDeps) {
    this.input = input;
    this.steer = createTurnSteer({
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
      workers: input.workers,
      mapGet: input.mapGet,
      interrupt: input.interrupt,
      acceptJob: (...args) => this.acceptJob(...args),
      guardBacklog: (job) => this.guardBacklog(job),
      startProgress: input.startProgress,
      drainInbox: () => this.drainInbox(),
    });
    this.worker = createTurnWorker({
      ...input,
      probe: this.steer.probe,
      dropReceipts: this.steer.dropReceipts,
      drainInbox: () => this.drainInbox(),
    });
  }

  guardBacklog = (job: JobRecord): boolean => {
    const { jobs, backlogLimit, appendLog, now, notices, log } = this.input;
    const pending = jobs.queuedCount();
    if (pending < backlogLimit) {
      this.backlogNotified = false;
      return false;
    }
    appendLog({ event: "queue-backlog", job: job.id, key: job.key, backlog: pending });
    if (!this.backlogNotified) {
      this.backlogNotified = true;
      const at = now();
      void notices
        .emit({ head: messageText("N4001", at), group: SYSTEM_GROUP, at })
        .catch((error) => log("warn", "queue-backlog-notice", errorMessage(error)));
    }
    return true;
  };

  startJob = (job: JobRecord): void => {
    const { convs, instanceId, now, isoNow, jobs, running, worker, runtimeInbounds } = {
      convs: this.input.convs,
      instanceId: this.input.instanceId,
      now: this.input.now,
      isoNow: this.input.isoNow,
      jobs: this.input.jobs,
      running: this.input.running,
      worker: this.worker,
      runtimeInbounds: this.input.runtimeInbounds,
    };
    const entry = convs.get(job.key) ??
      convs.ensure(job.key, { session: job.session, rootText: job.inbound.rootText }) ?? {
        key: job.key,
        session: job.session ?? job.key,
      };
    entry.channel = job.inbound.channel ?? entry.channel ?? null;
    entry.activeJob = job.id;
    convs.save(entry);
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
        this.input.log("error", "execute", errorMessage(error));
        job.status = "failed";
        job.error = errorMessage(error);
        job.updatedAt = this.input.isoNow();
        this.input.jobs.save(job);
      })
      .finally(async () => {
        this.input.running.delete(job.id);
        job.elapsedMs = this.input.now() - roundStartedAt(job);
        if (entry?.activeJob === job.id) {
          entry.activeJob = null;
          this.input.convs.save(entry);
        }
        await this.steer.dropReceipts(job);
        job.updatedAt = this.input.isoNow();
        this.input.jobs.save(job);
        runtimeInbounds.delete(job.id);
        this.drainInbox();
      });
  };

  drainInbox = (): void => {
    const { running, adapter, jobs, now } = this.input;
    while (running.size < adapter.maxWorkers) {
      const pick = jobs.queued(now()).find((job) => {
        if (job.waitFor === "settled") return false;
        const retryAt = Date.parse(job.retryAt ?? "");
        if (Number.isFinite(retryAt) && retryAt > now()) return false;
        return !this.steer.keyIsBusy(job.key, job);
      });
      if (!pick) return;
      this.startJob(pick);
    }
  };

  handle = async (inbound: TurnInbound) => {
    const { seen, notices, jobs, log, workers, mapGet, isoNow, startProgress } = this.input;
    const known = seen.get(inbound.dedupeId);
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
    if (notice) return this.steer.handleNoticeReply(inbound, notice);
    if (await this.steer.replaceRunningTurn(inbound)) {
    } else if (await this.steer.deliveredAsSteer(inbound)) return "steered";

    const job = this.acceptJob(inbound);
    if (this.guardBacklog(job)) {
      job.status = "failed";
      job.error = "queue-backlog";
      job.updatedAt = isoNow();
      jobs.save(job);
      seen.delete(inbound.dedupeId);
      return "backlog";
    }
    const live = mapGet(workers, inbound.key);
    const probed =
      live && !live.exited() ? await this.steer.probe(inbound.key) : { kind: "absent" };
    if (probed.kind === "busy") {
      job.waitFor = "settled";
      jobs.save(job);
    }
    startProgress(job);
    this.drainInbox();
    return "accepted";
  };

  acceptJob = (
    inbound: TurnInbound,
    { notice = null }: { notice?: Notice | null } = {},
    overrides: Record<string, unknown> = {},
  ) => {
    const { unitOfWork, jobs, convs, isoNow, pruneSeen, appendLog } = this.input;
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
  };

  dropReceipts = (job: JobRecord) => this.steer.dropReceipts(job);
  keyIsBusy = (key: string, job?: JobRecord | null) => this.steer.keyIsBusy(key, job);
  probe = (key: string) => this.steer.probe(key);
  releaseWaiter = (key: string) => this.steer.releaseWaiter(key);
  steerIntoRunning = (
    inbound: TurnInbound,
    kind: Parameters<ReturnType<typeof createTurnSteer>["steerIntoRunning"]>[1],
  ) => this.steer.steerIntoRunning(inbound, kind);
}

export function createTurn(input: TurnDeps): TurnRuntime {
  return new TurnRuntime(input);
}
