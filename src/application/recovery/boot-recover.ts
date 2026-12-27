import type {
  DeliveryOps,
  JobRecord,
  JobStore,
  LoopRecord,
  LoopStore,
  MetaStore,
  RestartOps,
  ScheduleOps,
  StopOps,
  TurnOps,
} from "../contracts/runtime.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type { TurnEvent } from "../../domain/jobs/turn-machine.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { ctxOf, isFinished } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { Loop } from "../../domain/loops/entity.ts";
import { nextAction } from "../../domain/jobs/next-action.ts";
import { messageText } from "../../domain/replies.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { shouldAnnounceBoot } from "../shared/boot.ts";

export interface BootRecoveryDepsClock {
  now: () => number;
  isoNow: () => string;
}

export interface BootRecoveryDepsStores {
  jobs: JobStore;
  loops: LoopStore;
  meta: MetaStore;
}

export interface BootRecoveryDepsOps {
  delivery: DeliveryOps;
  restart: RestartOps;
  schedule: ScheduleOps;
  stop: StopOps;
  turn: TurnOps;
  route: (job: JobRecord, event: TurnEvent) => Promise<void>;
}

export interface BootRecoveryDepsPlatform {
  adapter: PlatformAdapter;
  kill: (pid: number, signal?: NodeJS.Signals) => void;
  log: Log;
  appendLog: (record: Record<string, unknown>) => void;
  notices: NoticePort;
  probeAlive: (pid: unknown) => boolean;
  readBootIdImpl: () => string | null;
  readStartTicks: (pid: unknown) => string | null;
  instanceId: string;
}

export interface BootRecoveryDeps {
  clock: BootRecoveryDepsClock;
  stores: BootRecoveryDepsStores;
  ops: BootRecoveryDepsOps;
  platform: BootRecoveryDepsPlatform;
}

export class BootRecovery {
  constructor(private readonly deps: BootRecoveryDeps) {}

  pauseLegacySchedules(): number {
    const { loops } = this.deps.stores;
    const { notices, log } = this.deps.platform;
    const { now } = this.deps.clock;
    const legacy: LoopRecord[] = loops
      .list()
      .filter((loop) => loop && loop.state === "armed" && !String(loop.cron ?? "").trim());
    if (!legacy.length) return 0;
    for (const loop of legacy) {
      new Loop(loop).pause();
      loops.save(loop);
      const at = now();
      notices
        .emit({ head: messageText("N2001", at), text: loop.id, group: SYSTEM_GROUP, at })
        .catch((error) => log("warn", "legacy-schedule-notice", errorMessage(error)));
    }
    log("warn", "legacy-schedule-paused", legacy.map((loop) => loop.id).join(","));
    return legacy.length;
  }

  async recover(): Promise<number> {
    const { schedule, turn, stop, delivery } = this.deps.ops;
    const { jobs, loops } = this.deps.stores;
    const { adapter, log, appendLog, instanceId, readStartTicks, probeAlive, kill } =
      this.deps.platform;
    schedule.migrateScheduledPrompts();
    let touched = 0;
    for (const loop of loops.list()) {
      if (loop?.state !== "deleted" || schedule.loopBusy(loop.id)) continue;
      schedule.purgeLoopEverywhere(loop.id);
    }
    const orphanPoolPids = new Set<number>();
    const resumeAfter: JobRecord[] = [];
    for (const job of jobs.list()) {
      try {
        if (isFinished(job) || job.status === "interrupted") {
          if (job.progress || (job.receipts ?? []).length) {
            if (job.progress) {
              try {
                await adapter.onProgressDone(ctxOf(job));
              } catch (error) {
                log("warn", "progress-done", errorMessage(error));
              }
              new Job(job).dropProgress();
              jobs.save(job);
            }
            await turn.dropReceipts(job);
            touched += 1;
          }
          continue;
        }
        if (job.instanceId === instanceId) continue;
        const action = nextAction(job, {
          canEdit: true,
          chunkLimit: adapter.chunkLimit,
          media: delivery.mediaFor(job),
          readStartTicks,
          probeAlive,
        });
        if (action.type === "none") continue;
        if (action.type === "rerun") {
          new Job(job).markQueued();
          jobs.save(job);
          touched += 1;
          continue;
        }
        if (action.type === "interrupt-pooled") {
          if (action.pid) orphanPoolPids.add(action.pid);
          await stop.interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "reap-then-interrupt") {
          await stop.reapWorker(action.pid);
          await stop.interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "interrupt") {
          await stop.interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "resend") {
          await delivery.deliverAndRoute(job);
          touched += 1;
          continue;
        }
        if (action.type === "retry-delivery") {
          new Job(job).resumeDelivery();
          jobs.save(job);
          await delivery.deliverAndRoute(job);
          touched += 1;
          continue;
        }
        new Job(job).clearPending();
        jobs.save(job);
        touched += 1;
      } catch (error) {
        log("error", "recover-job", job.id, errorMessage(error));
      }
    }
    for (const pid of orphanPoolPids) {
      try {
        kill(-pid, "SIGTERM");
        appendLog({ event: "orphan-pool-term", pid });
      } catch {
        try {
          kill(pid, "SIGTERM");
        } catch {}
      }
    }
    const resumedKeys = new Set<string>();
    for (const job of resumeAfter.slice().reverse()) {
      const key = String(job.key ?? "");
      if (!key || resumedKeys.has(key)) continue;
      resumedKeys.add(key);
      try {
        const next = stop.spawnSuccessor(job, key, "");
        new Job(next).markAuto("boot-resume");
        jobs.save(next);
        appendLog({ event: "boot-resume", job: next.id, from: job.id, key });
        touched += 1;
      } catch (error) {
        log("error", "boot-resume", job.id, errorMessage(error));
      }
    }
    this.pauseLegacySchedules();
    const queued = jobs.list().find((job) => job.status === "queued");
    if (queued) await this.deps.ops.route(queued, { type: "start-now" });
    return touched;
  }

  async onReady(): Promise<boolean> {
    const { restart } = this.deps.ops;
    const { adapter, readBootIdImpl, notices, log } = this.deps.platform;
    const { meta } = this.deps.stores;
    const { now } = this.deps.clock;
    await restart.closeRestartSlot();
    if (adapter.bootNotice === false) return false;
    const bootId = readBootIdImpl();
    if (!bootId) {
      log("warn", "boot-notice", "no-boot-id");
      return false;
    }
    if (!shouldAnnounceBoot(meta.bootNotice()?.bootId ?? null, bootId)) return false;
    const at = now();
    try {
      const notice = await notices.emit({
        head: messageText("N1001", at),
        group: SYSTEM_GROUP,
        at,
      });
      meta.setBootNotice({ bootId, at: isoAt(at), noticeId: notice.id });
      log("info", "boot-notice", bootId, notice.id);
      return true;
    } catch (error) {
      log("error", "boot-notice", errorMessage(error));
      return false;
    }
  }
}
