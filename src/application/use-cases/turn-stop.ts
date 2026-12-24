import type { ReplyTarget } from "../contracts/messaging.ts";
import type { PromptLibrary } from "../prompts/assemble.ts";
import type { NoticeService } from "./notice-emit.ts";
import type { ApplicationServices } from "../contracts/services.ts";
import type { AppendLog, BoolCallback, ConversationStore, IsoNow, JobStore, KeyBusy, JobCallback, JobDelivery, JobVoidCallback, LatestJobLookup, LoopStore, MapOps, MetaStore, NoticeRepositoryPort, Now, PoolRegistry, RunningSet, RuntimeMap, SeenStore, WorkerRegistry, LooseRecord, RuntimeCallback , AcceptJobFn, CommandAction, DropReceiptsFn, GuardBacklogFn, InterruptFn, ProbeFn, PruneSeenFn, RoundStartedAtFn, JobRecord} from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { createJob, isFinished, kindOf } from "../../domain/jobs/model.ts";
import { messageText, replyText } from "../../domain/replies.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";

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
  db: unknown;
  drainInbox: () => void;
  dropQueued: (key: string) => string[];
  dropReceipts: DropReceiptsFn;
  identifierLine: JobCallback;
  isScheduled: (job: JobRecord) => boolean;
  isoNow: () => string;
  jobs: JobStore;
  kill: (pid: number, signal?: NodeJS.Signals) => void;
  latestJobFor: LatestJobLookup;
  log: Log;
  loopOfRound: (job: JobRecord) => LooseRecord | null;
  mapGet: MapOps["mapGet"];
  mapHas: MapOps["mapHas"];
  notRunningText: () => string;
  notes: RuntimeMap;
  notices: NoticeService;
  now: () => number;
  probeAlive: (pid: unknown) => boolean;
  prompts: PromptLibrary;
  replyToJob: (job: JobRecord | null, text: string) => Promise<boolean>;
  running: RunningSet;
  sendContext: (job: JobRecord) => ReplyTarget;
  services: ApplicationServices;
  stallGraceMs: number;
  workers: WorkerRegistry;
}

export function createStop(deps: StopDeps) {
  const { clearProgress, clearSyntheticBuffer, clearTurnWaiting, drainInbox, dropQueued, dropReceipts, isScheduled, latestJobFor, loopOfRound, notRunningText, replyToJob, sendContext } = deps;
  const {
    services, mapGet, mapHas, children, notes, kill, probeAlive, appendLog, log, isoNow, now, notices,
    prompts, db, stallGraceMs, identifierLine, botIdOfJob, running, workers, adapter, jobs, convs,
  } = deps;

  function terminationCode(job: any) {
    return kindOf(job) === "loop" ? "E5002" : "E5001";
  }

  function jobById(id: any) {
    return jobs.get(id);
  }

  async function finishStalled({ key, action, text }: any) {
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
      const lastAt = Date.parse(job.lastActivityAt ?? "");
      const notifiedAt = Date.parse(job.stallNotifiedAt ?? "");
      const stalled = [lastAt, notifiedAt].some(Number.isFinite);
      const at = stalled ? ([lastAt, notifiedAt].find(Number.isFinite) ?? now()) : now();
      job.stallCancelled = true;
      job.cutoffAt = isoAt(at);
      job.cutoffBasis = stalled ? "progress" : "stop";
      outcome = await terminate(key, terminationCode(job), job) as string;
      job.updatedAt = isoNow();
      appendLog({ event: "action", action, key, job: job.id, outcome });
      if (action !== "restart") return true;
    } else {
      appendLog({ event: "action", action, key, job: null, outcome });
    }
    const base = latestJobFor(key) ?? job;
    if (!base) return false;
    spawnSuccessor(base, key, text);
    return true;
  }

  function spawnSuccessor(base: any, key: any, text: any) {
    const prompt = [String(text ?? "").trim(), prompts.restartPrompt()].filter(Boolean).join("\n\n");
    const inbound = {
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
    const created = jobs.build(inbound, isoNow, { auto: "stall-restart" }) as any;
    if (loop) {
      created.kind = "loop";
      created.loop = { ...loop, resume: true };
      created.targetRoundId = base.targetRoundId ?? (db ? services.roundFor(db, loop.id, loop.round)?.id ?? null : null);
    }
    const next = jobs.add(created);
    appendLog({ event: "restart", job: next.id, from: base.id ?? null, key });
    drainInbox();
    return next;
  }

  async function cancelJob({ job: jobId }: any = {}) {
    const job = jobById(jobId);
    if (!job) return { rejected: "unknown" };
    if (job.status === "scheduled") return { rejected: "not-running", job: job.id };
    if (job.status === "queued") {
      job.status = "cancelled";
      job.error = "cancelled";
      job.updatedAt = isoNow();
      await clearProgress(job);
      await replyToJob(job, replyText("E1003", now()));
      return { job: job.id, outcome: "cancelled" };
    }
    if (isFinished(job)) return { rejected: "nothing-to-cancel", job: job.id };
    const ok = await finishStalled({ key: job.key, action: "cancel" });
    return ok ? { job: job.id, outcome: "cancelled" } : { rejected: "nothing-to-cancel", job: job.id };
  }

  async function restartJob({ job: jobId, text = "" }: any = {}) {
    const job = jobById(jobId);
    if (!job) return { rejected: "unknown" };
    if (job.status === "scheduled") return { rejected: "not-running", job: job.id };
    if (isFinished(job)) {
      if (!job.loopParkedAt) return { rejected: "not-running", job: job.id };
      const next = spawnSuccessor(job, job.key, text);
      return { job: job.id, outcome: "restarted", next: next.id };
    }
    const ok = await finishStalled({ key: job.key, action: "restart", text });
    return ok ? { job: job.id, outcome: "restarted" } : { rejected: "not-running", job: job.id };
  }

  function terminate(key: any, code: any, job: any, { graceMs = stallGraceMs }: any = {}) {
    const child = mapGet(children, key);
    if (!child) return Promise.resolve("absent");
    if (job?.id) notes.set(job.id, code);
    // Pooled session: cancel this slot only. Wait for its terminal; if it never comes,
    // kill the shared process only when no sibling turn is running.
    if (child.poolId) {
      return (async () => {
        try {
          await child.abort?.();
        } catch (error: any) {
          log("warn", "pool-abort", String(error?.message ?? error));
        }
        const settled = await (child.waitSettled?.(30_000) ?? Promise.resolve(true)).catch(() => false);
        if (settled) return "soft";
        if (child.hasOtherRunning?.()) {
          appendLog({ event: "pool-stuck", key, pid: child.pid ?? null });
          return "stuck";
        }
        try {
          kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill?.("SIGKILL");
          } catch {}
        }
        return "hard";
      })();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (result: any) => {
        if (done) return;
        done = true;
        clearInterval(watch);
        clearTimeout(timer);
        resolve(result);
      };
      const watch = setInterval(() => {
        if (!mapHas(children, key)) finish("soft");
      }, 250);
      const timer = setTimeout(() => {
        if (!mapHas(children, key)) return finish("soft");
        try {
          kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        finish("hard");
      }, graceMs);
      watch.unref?.();
      timer.unref?.();
      try {
        kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    });
  }

  function cancel(key: any) {
    if (!mapHas(children, key)) return false;
    const activeId = convs.get(key)?.activeJob;
    const job = activeId ? jobs.get(activeId) : latestJobFor(key);
    terminate(key, terminationCode(job), job).catch((error: any) => log("warn", "cancel-stop", String(error?.message ?? error)));
    return true;
  }

  async function reapWorker(pid: any) {
    if (!pid || !probeAlive(pid)) return "absent";
    try {
      kill(-pid, "SIGTERM");
    } catch {
      return "absent";
    }
    const deadline = Date.now() + stallGraceMs;
    while (probeAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
    if (!probeAlive(pid)) return "soft";
    try {
      kill(-pid, "SIGKILL");
    } catch {}
    return "hard";
  }

  async function interrupt(job: any, { notice = true }: any = {}) {
    if (!job.noticeSent && isScheduled(job)) {
      job.noticeSent = true;
    }
    if (notice && !job.noticeSent && !job.ephemeral) {
      const at = now();
      const code = terminationCode(job);
      try {
        if (kindOf(job) === "loop") {
          await notices.emit({ head: messageText(code, at), text: identifierLine(job), group: SYSTEM_GROUP, botId: botIdOfJob(job), at });
        } else {
          await adapter.reply(sendContext(job), replyText(code, at));
        }
        job.code = code;
      } catch (error: any) {
        log("error", kindOf(job) === "loop" ? "round-terminated-notice" : "interrupt-reply", String(error?.message ?? error));
      }
      job.noticeSent = true;
    }
    await clearProgress(job);
    clearTurnWaiting(job);
    clearSyntheticBuffer(job.key);
    if (job.ephemeral) {
      running.delete(job.id);
      mapGet(workers, job.key)?.setWakeBusy?.(false);
      const entry = convs.get(job.key);
      if (entry?.activeJob === job.id) entry.activeJob = null;
    }
    await dropReceipts(job);
    job.status = isScheduled(job) ? "cancelled" : "interrupted";
    job.error = isScheduled(job) ? "interrupted" : job.error;
    job.lease = null;
    job.answer = undefined;
    job.progress = null;
    job.updatedAt = isoNow();
    appendLog({ event: "interrupted", job: job.id, key: job.key });
  }

  return { terminationCode, jobById, finishStalled, spawnSuccessor, cancelJob, restartJob, terminate, cancel, reapWorker, interrupt };
}