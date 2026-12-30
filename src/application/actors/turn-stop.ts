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
  RoundLoop,
} from "../contracts/runtime.ts";
import type { ActorState } from "./actor-state.ts";
import type { TurnInbound } from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import { log } from "../shared/log.ts";
import { isFinished, kindOf } from "../../domain/jobs/model.ts";
import { messageText, replyText } from "../../domain/replies.ts";
import { formatSlackTs, isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const REAP_POLL_MS = 50;

export interface StopDepsClock {
  now: () => number;
  isoNow: () => string;
  timers: Timers;
}

export interface StopDepsStores {
  jobs: JobStore;
  convs: ConversationStore;
  runtime: ActorState;
}

export interface StopDepsOps {
  clearProgress: JobVoidCallback;
  clearSyntheticBuffer: (key: string) => void;
  clearTurnWaiting: (job: JobRecord) => void;
  dropQueued: (key: string) => string[];
  dropReceipts: DropReceiptsFn;
  isScheduled: (job: JobRecord) => boolean;
  latestJobFor: LatestJobLookup;
  notRunningText: () => string;
  loopOfRound: (job: JobRecord) => RoundLoop | null;
  stallGraceMs: number;
}

export interface StopDepsPlatform {
  adapter: PlatformAdapter;
  kill: (pid: number, signal?: NodeJS.Signals) => void;
  appendLog: (record: Record<string, unknown>) => void;
  notices: NoticePort;
  prompts: PromptLibrary;
  replyToJob: (job: JobRecord | null, text: string) => Promise<boolean>;
  sendContext: (job: JobRecord) => ReplyTarget;
  addresses: AddressRepository;
  botIdOfJob: JobCallback;
  probeAlive: (pid: unknown) => boolean;
}

export interface StopDeps {
  clock: StopDepsClock;
  stores: StopDepsStores;
  ops: StopDepsOps;
  platform: StopDepsPlatform;
}

export interface TurnStopOps {
  terminationCode(job: Pick<JobRecord, "kind"> | null | undefined): string;
  jobById(id: string | null | undefined): JobRecord | null;
  finishStalled(input: { key: string; action: string; text?: string }): Promise<boolean>;
  spawnSuccessor(base: JobRecord, key: string, text: string): JobRecord;
  cancelJob(input?: {
    job?: string | null;
  }): Promise<{ job: string; outcome: string } | { rejected: string; job?: string }>;
  restartJob(input?: {
    job?: string | null;
    text?: string;
  }): Promise<{ job: string; outcome: string; next?: string } | { rejected: string; job?: string }>;
  terminate(
    key: string,
    code: string,
    job: JobRecord | null,
    opts?: { graceMs?: number },
  ): Promise<string>;
  cancel(key: string): boolean;
  reapWorker(pid: unknown): Promise<string>;
  interrupt(job: JobRecord, opts?: { notice?: boolean }): Promise<void>;
}

export function makeTurnStop(deps: StopDeps): TurnStopOps {
  const terminationCode = (job: Pick<JobRecord, "kind"> | null | undefined): string =>
    kindOf(job) === "loop" ? "E5002" : "E5001";

  const jobById = (id: string | null | undefined): JobRecord | null =>
    id ? deps.stores.jobs.get(id) : null;

  function terminate(
    key: string,
    code: string,
    job: JobRecord | null,
    { graceMs = deps.ops.stallGraceMs }: { graceMs?: number } = {},
  ): Promise<string> {
    const child = deps.stores.runtime.childFor(key);
    if (!child) return Promise.resolve("absent");
    if (job?.id) deps.stores.runtime.setNote(job.id, code);
    const killChild = (signal: NodeJS.Signals) => {
      const pid = Number(child.pid);
      if (Number.isInteger(pid) && pid > 0) {
        try {
          deps.platform.kill(-pid, signal);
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
          deps.platform.appendLog({ event: "pool-stuck", key, pid: child.pid ?? null });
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
      deps.clock.timers.clearInterval(watch);
      deps.clock.timers.clearTimeout(timer);
      resolve(result);
    };
    const watch = deps.clock.timers.setInterval(() => {
      if (!deps.stores.runtime.hasChild(key)) finish("soft");
    }, 250);
    const timer = deps.clock.timers.setTimeout(() => {
      if (!deps.stores.runtime.hasChild(key)) return finish("soft");
      killChild("SIGKILL");
      finish("hard");
    }, graceMs);
    watch.unref?.();
    timer.unref?.();
    killChild("SIGTERM");
    return promise;
  }

  async function finishStalled({
    key,
    action,
    text = "",
  }: {
    key: string;
    action: string;
    text?: string;
  }): Promise<boolean> {
    const activeId = deps.stores.convs.get(key)?.activeJob;
    const active = activeId ? deps.stores.jobs.get(activeId) : null;
    const runningNow = Boolean(active) && deps.stores.runtime.hasChild(key);
    if (!runningNow) {
      const dropped = deps.ops.dropQueued(key);
      if (!dropped.length) {
        const target = active ?? deps.ops.latestJobFor(key);
        deps.platform.appendLog({
          event: "action",
          action,
          key,
          job: target?.id ?? null,
          note: "not-running",
        });
        if (target) await deps.platform.replyToJob(target, deps.ops.notRunningText());
        return false;
      }
      deps.platform.appendLog({
        event: "action",
        action,
        key,
        job: dropped.join(","),
        note: "dequeued",
      });
      if (action !== "restart") {
        await deps.platform.replyToJob(
          active ?? deps.ops.latestJobFor(key),
          replyText("E1003", deps.clock.now()),
        );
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
      const at = stalled ? (stamps[0] ?? deps.clock.now()) : deps.clock.now();
      new Job(job).recordCutoff({
        at: isoAt(at),
        basis: stalled ? "progress" : "stop",
        updatedAt: deps.clock.isoNow(),
      });
      deps.stores.jobs.save(job);
      outcome = (await terminate(key, terminationCode(job), job)) as string;
      deps.platform.appendLog({ event: "action", action, key, job: job.id, outcome });
      if (action !== "restart") return true;
    } else {
      deps.platform.appendLog({ event: "action", action, key, job: null, outcome });
    }
    const base = deps.ops.latestJobFor(key) ?? job;
    if (!base) return false;
    spawnSuccessor(base, key, text);
    return true;
  }

  const spawnSuccessor = (base: JobRecord, key: string, text: string): JobRecord => {
    const prompt = [String(text ?? "").trim(), deps.platform.prompts.restartPrompt()]
      .filter(Boolean)
      .join("\n\n");
    const loop = kindOf(base) === "loop" ? deps.ops.loopOfRound(base) : null;
    const inbound: TurnInbound = {
      ...base.inbound,
      key,
      session: base.session,
      noticeId: null,
      name: null,
      promptFile: null,
      ...(loop ? {} : { messageId: formatSlackTs(deps.clock.now()) }),
      dedupeId: `stall-restart-${deps.clock.now()}`,
      text: prompt,
      rootText: base.inbound?.rootText ?? prompt,
    };
    const created = deps.stores.jobs.build(inbound, deps.clock.isoNow, { auto: "stall-restart" });
    if (loop) {
      new Job(created).asLoop(
        { ...loop, resume: true },
        base.targetRoundId ??
          (loop ? deps.platform.addresses.roundIdFor(loop.id, loop.round) : null),
      );
    }
    const next = deps.stores.jobs.add(created);
    if (created.loop) deps.stores.runtime.setLoop(next.id, created.loop);
    deps.platform.appendLog({ event: "restart", job: next.id, from: base.id ?? null, key });
    return next;
  };

  const cancelJob = async ({ job: jobId }: { job?: string | null } = {}) => {
    const job = jobById(jobId);
    if (!job) return { rejected: "unknown" };
    if (job.status === "scheduled") return { rejected: "not-running", job: job.id };
    if (job.status === "queued") {
      new Job(job).cancel({ error: "cancelled", at: deps.clock.isoNow() });
      deps.stores.jobs.save(job);
      await deps.ops.clearProgress(job);
      await deps.platform.replyToJob(job, replyText("E1003", deps.clock.now()));
      return { job: job.id, outcome: "cancelled" };
    }
    if (isFinished(job)) return { rejected: "nothing-to-cancel", job: job.id };
    const ok = await finishStalled({ key: job.key, action: "cancel" });
    return ok
      ? { job: job.id, outcome: "cancelled" }
      : { rejected: "nothing-to-cancel", job: job.id };
  };

  const restartJob = async ({
    job: jobId,
    text = "",
  }: { job?: string | null; text?: string } = {}) => {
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
  };

  const cancel = (key: string): boolean => {
    if (!deps.stores.runtime.hasChild(key)) return false;
    const activeId = deps.stores.convs.get(key)?.activeJob;
    const job = activeId ? deps.stores.jobs.get(activeId) : deps.ops.latestJobFor(key);
    terminate(key, terminationCode(job), job).catch((error) =>
      log("warn", "cancel-stop", errorMessage(error)),
    );
    return true;
  };

  const reapWorker = async (pid: unknown): Promise<string> => {
    const target = Number(pid);
    if (!target || !deps.platform.probeAlive(target)) return "absent";
    try {
      deps.platform.kill(-target, "SIGTERM");
    } catch {
      return "absent";
    }
    const deadline = deps.clock.now() + deps.ops.stallGraceMs;
    while (deps.platform.probeAlive(target) && deps.clock.now() < deadline) {
      const wait = Promise.withResolvers<void>();
      deps.clock.timers.setTimeout(wait.resolve, REAP_POLL_MS);
      await wait.promise;
    }
    if (!deps.platform.probeAlive(target)) return "soft";
    try {
      deps.platform.kill(-target, "SIGKILL");
    } catch {}
    return "hard";
  };

  const interrupt = async (passed: JobRecord, { notice = true }: { notice?: boolean } = {}) => {
    const job = deps.stores.jobs.get(String(passed.id)) ?? passed;
    if (!job.noticeSent && deps.ops.isScheduled(job)) {
      new Job(job).markNoticeSent();
    }
    if (notice && !job.noticeSent && !job.ephemeral) {
      const at = deps.clock.now();
      const code = terminationCode(job);
      try {
        if (kindOf(job) === "loop") {
          await deps.platform.notices.emit({
            head: messageText(code, at),
            text: identifierLine(job, deps.stores.runtime.loopFor(job.id) ?? job.loop),
            group: SYSTEM_GROUP,
            botId: deps.platform.botIdOfJob(job),
            at,
          });
        } else {
          await deps.platform.adapter.reply(deps.platform.sendContext(job), replyText(code, at));
        }
        new Job(job).markCode(code);
      } catch (error) {
        log(
          "error",
          kindOf(job) === "loop" ? "round-terminated-notice" : "interrupt-reply",
          errorMessage(error),
        );
      }
      new Job(job).markNoticeSent();
    }
    await deps.ops.clearProgress(job);
    deps.ops.clearTurnWaiting(job);
    deps.ops.clearSyntheticBuffer(job.key);
    if (job.ephemeral) {
      deps.stores.runtime.unmarkRunning(job.id);
      deps.stores.runtime.workerFor(job.key)?.setWakeBusy?.(false);
      const entry = deps.stores.convs.get(job.key);
      if (entry?.activeJob === job.id) {
        new Thread(entry).setActiveJob(null);
        if (entry) deps.stores.convs.save(entry);
      }
    }
    await deps.ops.dropReceipts(job);
    new Job(job).interrupt({ scheduled: deps.ops.isScheduled(job), at: deps.clock.isoNow() });
    deps.stores.jobs.save(job);
    deps.platform.appendLog({ event: "interrupted", job: job.id, key: job.key });
  };

  return {
    terminationCode,
    jobById,
    finishStalled,
    spawnSuccessor,
    cancelJob,
    restartJob,
    terminate,
    cancel,
    reapWorker,
    interrupt,
  };
}
