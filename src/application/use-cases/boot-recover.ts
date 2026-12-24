import type { AppendLog, BoolCallback, ConversationStore, IsoNow, JobStore, KeyBusy, JobCallback, JobDelivery, JobVoidCallback, LatestJobLookup, LoopStore, MapOps, MetaStore, NoticeRepositoryPort, Now, PoolRegistry, RunningSet, RuntimeMap, SeenStore, WorkerRegistry, LooseRecord, RuntimeCallback , DeliveryOps, RestartOps, ScheduleOps, StopOps, TurnOps, RestartRepoOps} from "../contracts/runtime.ts";
import type { NoticeService } from "./notice-emit.ts";
import type { ApplicationServices } from "../contracts/services.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { ctxOf, isFinished } from "../../domain/jobs/model.ts";
import { nextAction } from "../../domain/jobs/next-action.ts";
import { messageText } from "../../domain/replies.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";

export interface BootRecoveryDeps {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  delivery: DeliveryOps;
  instanceId: string;
  isoNow: () => string;
  jobs: JobStore;
  kill: (pid: number, signal?: NodeJS.Signals) => void;
  log: Log;
  loops: LoopStore;
  meta: MetaStore;
  notices: NoticeService;
  now: () => number;
  probeAlive: (pid: unknown) => boolean;
  readBootIdImpl: () => string | null;
  readStartTicks: (pid: unknown) => string | null;
  restart: RestartOps;
  schedule: ScheduleOps;
  services: ApplicationServices;
  stop: StopOps;
  turn: TurnOps;
}

export function createBootRecovery(deps: BootRecoveryDeps) {
  const { services, schedule, turn, stop, delivery, restart, jobs, loops, meta, notices, adapter, log, appendLog, now, isoNow, instanceId, readStartTicks, probeAlive, kill, readBootIdImpl } = deps;

  function pauseLegacySchedules() {
    const legacy: any[] = loops.list().filter((loop: any) => loop && loop.state === "armed" && !String(loop.cron ?? "").trim());
    if (!legacy.length) return 0;
    for (const loop of legacy) {
      loop.state = "paused";
      const at = now();
      notices
        .emit({ head: messageText("N2001", at), text: loop.id, group: SYSTEM_GROUP, at })
        .catch((error: any) => log("warn", "legacy-schedule-notice", String(error?.message ?? error)));
    }
    log("warn", "legacy-schedule-paused", legacy.map((loop) => loop.id).join(","));
    return legacy.length;
  }

  async function recover() {
    schedule.migrateScheduledPrompts();
    let touched = 0;
    for (const loop of loops.list()) {
      if (loop?.state !== "deleted" || schedule.loopBusy(loop.id)) continue;
      schedule.purgeLoopEverywhere(loop.id);
    }
    const orphanPoolPids = new Set<any>();
    const resumeAfter: any[] = [];
    for (const job of jobs.list()) {
      try {
        if (isFinished(job) || job.status === "interrupted") {
          if (job.progress || (job.receipts ?? []).length) {
            if (job.progress) {
              try {
                await adapter.onProgressDone(ctxOf(job));
              } catch (error: any) {
                log("warn", "progress-done", String(error?.message ?? error));
              }
              job.progress = null;
            }
            await turn.dropReceipts(job);
            touched += 1;
          }
          continue;
        }
        if (job.instanceId === instanceId) continue;
        const action = nextAction(job, { canEdit: true, chunkLimit: adapter.chunkLimit, media: delivery.mediaFor(job), readStartTicks, probeAlive });
        if (action.type === "none") continue;
        if (action.type === "rerun") {
          job.status = "queued";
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
          await delivery.deliver(job);
          touched += 1;
          continue;
        }
        if (action.type === "retry-delivery") {
          job.status = "answered";
          await delivery.deliver(job);
          touched += 1;
          continue;
        }
        job.answer = null;
        job.progress = null;
        touched += 1;
      } catch (error: any) {
        log("error", "recover-job", job.id, String(error?.message ?? error));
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
    const resumedKeys = new Set();
    for (const job of resumeAfter.slice().reverse()) {
      const key = String(job.key ?? "");
      if (!key || resumedKeys.has(key)) continue;
      resumedKeys.add(key);
      try {
        const next = stop.spawnSuccessor(job, key, "");
        next.auto = "boot-resume";
        appendLog({ event: "boot-resume", job: next.id, from: job.id, key });
        touched += 1;
      } catch (error: any) {
        log("error", "boot-resume", job.id, String(error?.message ?? error));
      }
    }
    pauseLegacySchedules();
    turn.drainInbox();
    return touched;
  }

  async function onReady() {
    await restart.closeRestartSlot();
    if (adapter.bootNotice === false) return false;
    const bootId = readBootIdImpl();
    if (!bootId) {
      log("warn", "boot-notice", "no-boot-id");
      return false;
    }
    if (!services.shouldAnnounceBoot(meta.bootNotice()?.bootId ?? null, bootId)) return false;
    const at = now();
    try {
      const notice = await notices.emit({ head: messageText("N1001", at), group: SYSTEM_GROUP, at });
      meta.setBootNotice({ bootId, at: isoAt(at), noticeId: notice.id });
      log("info", "boot-notice", bootId, notice.id);
      return true;
    } catch (error: any) {
      log("error", "boot-notice", String(error?.message ?? error));
      return false;
    }
  }

  return { recover, onReady, pauseLegacySchedules };
}
