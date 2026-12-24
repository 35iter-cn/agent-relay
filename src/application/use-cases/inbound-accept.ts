import type { PromptLibrary } from "../prompts/assemble.ts";
import type { NoticeService } from "./notice-emit.ts";
import type { ApplicationServices } from "../contracts/services.ts";
import type { AppendLog, BoolCallback, ConversationStore, IsoNow, JobStore, KeyBusy, JobCallback, JobDelivery, JobVoidCallback, LatestJobLookup, LoopStore, MapOps, MetaStore, NoticeRepositoryPort, Now, PoolRegistry, RunningSet, RuntimeMap, SeenStore, WorkerRegistry, LooseRecord, RuntimeCallback , AcceptJobFn, CommandAction, DropReceiptsFn, GuardBacklogFn, InterruptFn, ProbeFn, PruneSeenFn, RoundStartedAtFn,} from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { messageText } from "../../domain/replies.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { createTurnSteer } from "./inbound-steer.ts";
import { createTurnWorker, type TurnWorkerDeps } from "./turn-run.ts";

export interface TurnDeps {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  backlogLimit: number;
  convs: ConversationStore;
  db: unknown;
  instanceId: string;
  interrupt: InterruptFn;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  mapGet: MapOps["mapGet"];
  notices: NoticeService;
  now: () => number;
  prompts: PromptLibrary;
  pruneSeen: PruneSeenFn;
  roundStartedAt: RoundStartedAtFn;
  running: RunningSet;
  runtimeInbounds: RuntimeMap;
  seen: SeenStore;
  services: ApplicationServices;
  startProgress: JobVoidCallback;
  workers: WorkerRegistry;
}

export function createTurn(input: TurnDeps) {
  const {
    services, adapter, now, isoNow, instanceId, log, appendLog, notices, running, runtimeInbounds,
    workers, mapGet, backlogLimit, jobs, convs, seen, startProgress, pruneSeen, roundStartedAt,
  } = input;

  let backlogNotified = false;

  /**
   * A backlog is a circuit breaker, not a tuning knob: normal bursts never reach it.
   * The incident drops exactly one message and tells the system group once.
   */
  function guardBacklog(job: any): boolean {
    const pending = jobs.queuedCount();
    if (pending < backlogLimit) {
      backlogNotified = false;
      return false;
    }
    appendLog({ event: "queue-backlog", job: job.id, key: job.key, backlog: pending });
    if (!backlogNotified) {
      backlogNotified = true;
      const at = now();
      void notices.emit({ head: messageText("N4001", at), group: SYSTEM_GROUP, at }).catch((error: any) =>
        log("warn", "queue-backlog-notice", String(error instanceof Error ? error.message : error)),
      );
    }
    return true;
  }

  const steer = createTurnSteer({
    services, adapter, log, appendLog: input.appendLog, isoNow, prompts: input.prompts, jobs, convs, seen,
    workers, mapGet, db: input.db, interrupt: input.interrupt, acceptJob, guardBacklog,
    startProgress, drainInbox: () => drainInbox(),
  });

  const worker = createTurnWorker({
    ...input,
    probe: steer.probe,
    dropReceipts: steer.dropReceipts,
    drainInbox: () => drainInbox(),
  } as unknown as TurnWorkerDeps);

  function startJob(job: any) {
    const entry = convs.get(job.key) ?? convs.ensure(job.key, { session: job.session, rootText: job.inbound.rootText });
    if (entry) {
      entry.channel = job.inbound.channel ?? entry.channel ?? null;
      entry.activeJob = job.id;
    }
    job.status = "running";
    job.instanceId = instanceId;
    delete job.retryAt;
    job.lease = { pid: null, startTicks: null, startedAt: now() };
    job.updatedAt = isoNow();
    running.add(job.id);
    worker.execute(job, entry)
      .catch((error: any) => {
        log("error", "execute", String(error?.message ?? error));
        job.status = "failed";
        job.error = String(error?.message ?? error);
      })
      .finally(async () => {
        running.delete(job.id);
        job.elapsedMs = now() - roundStartedAt(job);
        if (entry?.activeJob === job.id) entry.activeJob = null;
        await steer.dropReceipts(job);
        job.updatedAt = isoNow();
        runtimeInbounds.delete(job.id);
        drainInbox();
      });
  }

  function drainInbox() {
    while (running.size < adapter.maxWorkers) {
      const pick = jobs.queued(now()).find((job: any) => {
        if (job.waitFor === "settled") return false;
        const retryAt = Date.parse(job.retryAt ?? "");
        if (Number.isFinite(retryAt) && retryAt > now()) return false;
        return !steer.keyIsBusy(job.key, job);
      });
      if (!pick) return;
      startJob(pick);
    }
  }

  async function handle(inbound: any) {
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

    const job = acceptJob(inbound) as any;
    // Guard before the probe: acceptJob and guardBacklog are synchronous, so no other
    // handler can run drainInbox and start this job before the backlog decision.
    if (guardBacklog(job)) {
      job.status = "failed";
      job.error = "queue-backlog";
      job.updatedAt = isoNow();
      seen.delete(inbound.dedupeId);
      return "backlog";
    }
    const live = mapGet(workers, inbound.key);
    const probed = live && !live.exited() ? await steer.probe(inbound.key) : { kind: "absent" };
    if (probed.kind === "busy") {
      job.waitFor = "settled";
    }
    startProgress(job);
    drainInbox();
    return "accepted";
  }

  function acceptJob(inbound: any, { notice = null }: any = {}, overrides: Record<string, any> = {}) {
    const created = jobs.build(inbound, isoNow, overrides) as any;
    const job = jobs.add(created);
    const entry = convs.get(job.key) ?? convs.ensure(job.key, { session: job.session, rootText: job.inbound.rootText });
    if (entry) {
      entry.lastMsgTs = job.createdAt;
      if (!entry.rootText) entry.rootText = job.inbound.rootText;
      if (notice) entry.noticeId = notice.id;
    }
    pruneSeen();
    appendLog({ event: "accepted", job: job.id, key: job.key, session: job.session, notice: notice?.id ?? null });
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
