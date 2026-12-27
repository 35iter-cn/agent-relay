import type { ReplyTarget } from "../contracts/messaging.ts";
import type { PromptLibrary } from "../contracts/prompts.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type { AddressRepository } from "../contracts/persistence.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { Thread } from "../../domain/threads/entity.ts";
import type { Timers } from "../contracts/clock.ts";
import { parseAt } from "../../domain/shared/time.ts";
import { identifierLine } from "../shared/job-labels.ts";
import type {
  ConversationStore,
  DropReceiptsFn,
  JobCallback,
  JobRecord,
  JobStore,
  JobVoidCallback,
  LatestJobLookup,
  NoticeMap,
  RoundLoop,
  RunningSet,
  WorkerRegistry,
} from "../contracts/runtime.ts";
import type { MapOps } from "../../domain/shared/maps.ts";
import type { TurnInbound } from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import { isFinished, kindOf } from "../../domain/jobs/model.ts";
import { messageText, replyText } from "../../domain/replies.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const REAP_POLL_MS = 50;

export interface StopDeps {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  children: WorkerRegistry;
  clearProgress: JobVoidCallback;
  clearSyntheticBuffer: (key: string) => void;
  clearTurnWaiting: (job: JobRecord) => void;
  convs: ConversationStore;
  dropQueued: (key: string) => string[];
  dropReceipts: DropReceiptsFn;
  isScheduled: (job: JobRecord) => boolean;
  isoNow: () => string;
  jobs: JobStore;
  kill: (pid: number, signal?: NodeJS.Signals) => void;
  latestJobFor: LatestJobLookup;
  log: Log;
  loopOfRound: (job: JobRecord) => RoundLoop | null;
  mapGet: MapOps["mapGet"];
  mapHas: MapOps["mapHas"];
  notRunningText: () => string;
  notes: NoticeMap;
  notices: NoticePort;
  now: () => number;
  timers: Timers;
  probeAlive: (pid: unknown) => boolean;
  prompts: PromptLibrary;
  replyToJob: (job: JobRecord | null, text: string) => Promise<boolean>;
  running: RunningSet;
  sendContext: (job: JobRecord) => ReplyTarget;
  addresses: AddressRepository;
  stallGraceMs: number;
  workers: WorkerRegistry;
}

export class TurnStop {
  constructor(private readonly deps: StopDeps) {}

  terminationCode = (job: Pick<JobRecord, "kind"> | null | undefined): string =>
    kindOf(job) === "loop" ? "E5002" : "E5001";

  jobById = (id: string | null | undefined): JobRecord | null =>
    id ? this.deps.jobs.get(id) : null;

  finishStalled = async ({
    key,
    action,
    text = "",
  }: {
    key: string;
    action: string;
    text?: string;
  }): Promise<boolean> => {
    const {
      convs,
      jobs,
      mapHas,
      children,
      dropQueued,
      appendLog,
      latestJobFor,
      replyToJob,
      notRunningText,
      now,
      isoNow,
    } = this.deps;
    const activeId = convs.get(key)?.activeJob;
    const active = activeId ? jobs.get(activeId) : null;
    const runningNow = Boolean(active) && mapHas(children, key);
    if (!runningNow) {
      const dropped = dropQueued(key);
      if (!dropped.length) {
        const target = active ?? latestJobFor(key);
        appendLog({ event: "action", action, key, job: target?.id ?? null, note: "not-running" });
        if (target) await replyToJob(target, notRunningText());
        return false;
      }
      appendLog({ event: "action", action, key, job: dropped.join(","), note: "dequeued" });
      if (action !== "restart") {
        await replyToJob(active ?? latestJobFor(key), replyText("E1003", now()));
        return true;
      }
    }
    const job = runningNow ? active : null;
    let outcome = "dequeued";
    if (job) {
      const lastAt = parseAt(job.lastActivityAt);
      const notifiedAt = parseAt(job.stallNotifiedAt);
      const stamps = [lastAt, notifiedAt].filter((value): value is number => value != null);
      const stalled = stamps.length > 0;
      const at = stalled ? (stamps[0] ?? now()) : now();
      job.stallCancelled = true;
      job.cutoffAt = isoAt(at);
      job.cutoffBasis = stalled ? "progress" : "stop";
      outcome = (await this.terminate(key, this.terminationCode(job), job)) as string;
      job.updatedAt = isoNow();
      jobs.save(job);
      appendLog({ event: "action", action, key, job: job.id, outcome });
      if (action !== "restart") return true;
    } else {
      appendLog({ event: "action", action, key, job: null, outcome });
    }
    const base = latestJobFor(key) ?? job;
    if (!base) return false;
    this.spawnSuccessor(base, key, text);
    return true;
  };

  spawnSuccessor = (base: JobRecord, key: string, text: string): JobRecord => {
    const { prompts, now, jobs, isoNow, loopOfRound, addresses, appendLog } = this.deps;
    const prompt = [String(text ?? "").trim(), prompts.restartPrompt()]
      .filter(Boolean)
      .join("\n\n");
    const inbound: TurnInbound = {
      ...base.inbound,
      key,
      session: base.session,
      noticeId: null,
      name: null,
      promptFile: null,
      dedupeId: `stall-restart-${now()}`,
      text: prompt,
      rootText: base.inbound?.rootText ?? prompt,
    };
    const loop = kindOf(base) === "loop" ? loopOfRound(base) : null;
    const created = jobs.build(inbound, isoNow, { auto: "stall-restart" });
    if (loop) {
      created.kind = "loop";
      created.loop = { ...loop, resume: true };
      created.targetRoundId =
        base.targetRoundId ?? (loop ? addresses.roundIdFor(loop.id, loop.round) : null);
    }
    const next = jobs.add(created);
    appendLog({ event: "restart", job: next.id, from: base.id ?? null, key });
    return next;
  };

  cancelJob = async ({ job: jobId }: { job?: string | null } = {}) => {
    const job = this.jobById(jobId);
    if (!job) return { rejected: "unknown" };
    if (job.status === "scheduled") return { rejected: "not-running", job: job.id };
    const { isoNow, jobs, clearProgress, replyToJob, now } = this.deps;
    if (job.status === "queued") {
      new Job(job).cancel({ error: "cancelled", at: isoNow() });
      jobs.save(job);
      await clearProgress(job);
      await replyToJob(job, replyText("E1003", now()));
      return { job: job.id, outcome: "cancelled" };
    }
    if (isFinished(job)) return { rejected: "nothing-to-cancel", job: job.id };
    const ok = await this.finishStalled({ key: job.key, action: "cancel" });
    return ok
      ? { job: job.id, outcome: "cancelled" }
      : { rejected: "nothing-to-cancel", job: job.id };
  };

  restartJob = async ({ job: jobId, text = "" }: { job?: string | null; text?: string } = {}) => {
    const job = this.jobById(jobId);
    if (!job) return { rejected: "unknown" };
    if (job.status === "scheduled") return { rejected: "not-running", job: job.id };
    if (isFinished(job)) {
      if (!job.loopParkedAt) return { rejected: "not-running", job: job.id };
      const next = this.spawnSuccessor(job, job.key, text);
      return { job: job.id, outcome: "restarted", next: next.id };
    }
    const ok = await this.finishStalled({ key: job.key, action: "restart", text });
    return ok ? { job: job.id, outcome: "restarted" } : { rejected: "not-running", job: job.id };
  };

  terminate = (
    key: string,
    code: string,
    job: JobRecord | null,
    { graceMs = this.deps.stallGraceMs }: { graceMs?: number } = {},
  ): Promise<string> => {
    const { mapGet, children, notes, kill, log, appendLog, mapHas } = this.deps;
    const child = mapGet(children, key);
    if (!child) return Promise.resolve("absent");
    if (job?.id) notes.set(job.id, code);
    const killChild = (signal: NodeJS.Signals) => {
      const pid = Number(child.pid);
      if (Number.isInteger(pid) && pid > 0) {
        try {
          kill(-pid, signal);
        } catch {
          try {
            child.kill?.(signal);
          } catch {}
        }
        return;
      }
      try {
        child.kill?.(signal);
      } catch {}
    };
    if (child.poolId) {
      return (async () => {
        try {
          await child.abort?.();
        } catch (error) {
          log("warn", "pool-abort", errorMessage(error));
        }
        const settled = await (child.waitSettled?.(30_000) ?? Promise.resolve(true)).catch(
          () => false,
        );
        if (settled) return "soft";
        if (child.hasOtherRunning?.()) {
          appendLog({ event: "pool-stuck", key, pid: child.pid ?? null });
          return "stuck";
        }
        killChild("SIGKILL");
        return "hard";
      })();
    }
    const { promise, resolve } = Promise.withResolvers<string>();
    let done = false;
    const finish = (result: string) => {
      if (done) return;
      done = true;
      this.deps.timers.clearInterval(watch);
      this.deps.timers.clearTimeout(timer);
      resolve(result);
    };
    const watch = this.deps.timers.setInterval(() => {
      if (!mapHas(children, key)) finish("soft");
    }, 250);
    const timer = this.deps.timers.setTimeout(() => {
      if (!mapHas(children, key)) return finish("soft");
      killChild("SIGKILL");
      finish("hard");
    }, graceMs);
    watch.unref?.();
    timer.unref?.();
    killChild("SIGTERM");
    return promise;
  };

  cancel = (key: string): boolean => {
    const { mapHas, children, convs, jobs, latestJobFor, log } = this.deps;
    if (!mapHas(children, key)) return false;
    const activeId = convs.get(key)?.activeJob;
    const job = activeId ? jobs.get(activeId) : latestJobFor(key);
    this.terminate(key, this.terminationCode(job), job).catch((error) =>
      log("warn", "cancel-stop", errorMessage(error)),
    );
    return true;
  };

  reapWorker = async (pid: unknown): Promise<string> => {
    const { probeAlive, kill, stallGraceMs, now, timers } = this.deps;
    const target = Number(pid);
    if (!target || !probeAlive(target)) return "absent";
    try {
      kill(-target, "SIGTERM");
    } catch {
      return "absent";
    }
    const deadline = now() + stallGraceMs;
    while (probeAlive(target) && now() < deadline) {
      const wait = Promise.withResolvers<void>();
      timers.setTimeout(wait.resolve, REAP_POLL_MS);
      await wait.promise;
    }
    if (!probeAlive(target)) return "soft";
    try {
      kill(-target, "SIGKILL");
    } catch {}
    return "hard";
  };

  interrupt = async (
    job: JobRecord,
    { notice = true }: { notice?: boolean } = {},
  ): Promise<void> => {
    const {
      isScheduled,
      now,
      notices,
      adapter,
      sendContext,
      log,
      clearProgress,
      clearTurnWaiting,
      clearSyntheticBuffer,
      running,
      mapGet,
      workers,
      convs,
      dropReceipts,
      isoNow,
      jobs,
      appendLog,
      botIdOfJob,
    } = this.deps;
    if (!job.noticeSent && isScheduled(job)) {
      new Job(job).markNoticeSent();
    }
    if (notice && !job.noticeSent && !job.ephemeral) {
      const at = now();
      const code = this.terminationCode(job);
      try {
        if (kindOf(job) === "loop") {
          await notices.emit({
            head: messageText(code, at),
            text: identifierLine(job),
            group: SYSTEM_GROUP,
            botId: botIdOfJob(job),
            at,
          });
        } else {
          await adapter.reply(sendContext(job), replyText(code, at));
        }
        job.code = code;
      } catch (error) {
        log(
          "error",
          kindOf(job) === "loop" ? "round-terminated-notice" : "interrupt-reply",
          errorMessage(error),
        );
      }
      new Job(job).markNoticeSent();
    }
    await clearProgress(job);
    clearTurnWaiting(job);
    clearSyntheticBuffer(job.key);
    if (job.ephemeral) {
      running.delete(job.id);
      mapGet(workers, job.key)?.setWakeBusy?.(false);
      const entry = convs.get(job.key);
      if (entry?.activeJob === job.id) {
        new Thread(entry).setActiveJob(null);
        if (entry) convs.save(entry);
      }
    }
    await dropReceipts(job);
    new Job(job).interrupt({ scheduled: isScheduled(job), at: isoNow() });
    jobs.save(job);
    appendLog({ event: "interrupted", job: job.id, key: job.key });
  };
}
