import type { ReplyTarget } from "../contracts/messaging.ts";
import type { PromptLibrary } from "../contracts/prompts.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type { AddressRepository } from "../contracts/persistence.ts";
import { identifierLine } from "../shared/job-labels.ts";
import type {
  ConversationStore,
  DropReceiptsFn,
  JobCallback,
  JobRecord,
  JobStore,
  JobVoidCallback,
  LatestJobLookup,
  MapOps,
  NoticeMap,
  RoundLoop,
  RunningSet,
  WorkerRegistry,
} from "../contracts/runtime.ts";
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
  drainInbox: () => void;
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
      const lastAt = Date.parse(job.lastActivityAt ?? "");
      const notifiedAt = Date.parse(job.stallNotifiedAt ?? "");
      const stalled = [lastAt, notifiedAt].some(Number.isFinite);
      const at = stalled ? ([lastAt, notifiedAt].find(Number.isFinite) ?? now()) : now();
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
    const { prompts, now, jobs, isoNow, loopOfRound, addresses, appendLog, drainInbox } = this.deps;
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
    drainInbox();
    return next;
  };

  cancelJob = async ({ job: jobId }: { job?: string | null } = {}) => {
    const job = this.jobById(jobId);
    if (!job) return { rejected: "unknown" };
    if (job.status === "scheduled") return { rejected: "not-running", job: job.id };
    const { isoNow, jobs, clearProgress, replyToJob, now } = this.deps;
    if (job.status === "queued") {
      job.status = "cancelled";
      job.error = "cancelled";
      job.updatedAt = isoNow();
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
    return new Promise<string>((resolve) => {
      let done = false;
      const finish = (result: string) => {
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
        killChild("SIGKILL");
        finish("hard");
      }, graceMs);
      watch.unref?.();
      timer.unref?.();
      killChild("SIGTERM");
    });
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
    const { probeAlive, kill, stallGraceMs } = this.deps;
    const target = Number(pid);
    if (!target || !probeAlive(target)) return "absent";
    try {
      kill(-target, "SIGTERM");
    } catch {
      return "absent";
    }
    const deadline = Date.now() + stallGraceMs;
    while (probeAlive(target) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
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
      job.noticeSent = true;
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
      job.noticeSent = true;
    }
    await clearProgress(job);
    clearTurnWaiting(job);
    clearSyntheticBuffer(job.key);
    if (job.ephemeral) {
      running.delete(job.id);
      mapGet(workers, job.key)?.setWakeBusy?.(false);
      const entry = convs.get(job.key);
      if (entry?.activeJob === job.id) {
        entry.activeJob = null;
        if (entry) convs.save(entry);
      }
    }
    await dropReceipts(job);
    job.status = isScheduled(job) ? "cancelled" : "interrupted";
    job.error = isScheduled(job) ? "interrupted" : job.error;
    job.lease = null;
    job.answer = undefined;
    job.progress = null;
    job.updatedAt = isoNow();
    jobs.save(job);
    appendLog({ event: "interrupted", job: job.id, key: job.key });
  };
}

export function createStop(deps: StopDeps): TurnStop {
  return new TurnStop(deps);
}
