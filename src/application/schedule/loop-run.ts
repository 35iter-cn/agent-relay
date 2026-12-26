import type { NoticePort } from "../contracts/notice.ts";
import type { LoopHistoryPort, PromptRepositoryPort } from "../contracts/persistence.ts";
import type { LoopService } from "../services/loops.ts";
import { ScheduleRuntime, type SchedulerDeps } from "./schedule-job.ts";
import { parseRoundKey } from "../shared/round-key.ts";
import type {
  AcceptJobFn,
  ConversationStore,
  JobRecord,
  JobStore,
  LoopRecord,
  LoopStore,
  MetaStore,
  RoundLoop,
  RunningSet,
} from "../contracts/runtime.ts";
import type { Loop } from "../../domain/loops/types.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { isFinished, kindOf } from "../../domain/jobs/model.ts";
import { LOOP_THROTTLE_MS } from "../shared/limits.ts";
import { messageText } from "../../domain/replies.ts";
import { loopBotId } from "../../domain/loops/model.ts";
import {
  LOOP_ROUNDS_PER_HOUR,
  loopLateMs,
  roundSkipReason,
  roundsInLastHour,
} from "../../domain/loops/schedule.ts";
import { roundKeyFor, roundTitle, truncateOutput } from "../../domain/loops/round.ts";
import { isoAt, localStamp } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";

export interface LoopRunnerDeps {
  acceptJob: AcceptJobFn;
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  config: RelayConfig;
  convs: ConversationStore;
  drainInbox: () => void;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  loopHistoryDir: string;
  loopThrottleMs?: number;
  loops: LoopStore;
  meta: MetaStore;
  notices: NoticePort;
  now: () => number;
  running: RunningSet;
  history: LoopHistoryPort;
  loopService: LoopService;
  prompts: PromptRepositoryPort;
}

function createLoopRunnerImpl(deps: LoopRunnerDeps) {
  const { acceptJob, drainInbox } = deps;
  const {
    history,
    loopService,
    prompts,
    adapter,
    notices,
    log,
    appendLog,
    isoNow,
    now,
    config,
    running,
    loopHistoryDir,
    jobs,
    convs,
    loops,
    meta,
  } = deps;

  function loopLastLine(loop: Loop): string {
    const at = Date.parse(loop.lastRunAt ?? "");
    if (!Number.isFinite(at)) return "This is the first round.";
    return `${localStamp(at)} ${loop.lastOutcome ?? "-"} (${loop.lastRunId ?? "-"})`;
  }

  function loopOfRound(job: JobRecord): RoundLoop | null {
    if (job?.loop?.id) return job.loop;
    const parsed = parseRoundKey(job?.key);
    const loop = parsed ? loops.get(parsed.loopId) : null;
    if (!parsed || !loop) return null;
    return {
      id: loop.id,
      title: loop.title ?? null,
      round: parsed.round,
      prompt:
        prompts.resolveLoopPrompt(prompts.canonicalPromptPath(config.configDir, loop.id)).text ??
        "",
      promptFile: prompts.canonicalPromptPath(config.configDir, loop.id),
      dir: prompts.loopDir(config.configDir, loop.id),
      last: loopLastLine(loop),
      trigger: "resume",
      lateMs: 0,
      botId: job.inbound?.botId ?? loopBotId(loop),
    };
  }

  function roundTargetOf(job: JobRecord): RoundLoop | null {
    if (kindOf(job) === "loop") return job.loop ?? loopOfRound(job);
    if (job.targetRoundId != null) return loopOfRound(job);
    return null;
  }

  function openRoundJob(loop: LoopRecord): JobRecord | null {
    if (!loop?.lastRunId) return null;
    const job = jobs.findByDedupe(loop.lastRunId);
    return job && !isFinished(job) ? job : null;
  }

  function roundJobIdsOf(loopId: string): string[] {
    const pattern = new RegExp(`^${String(loopId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-r\\d+$`);
    return jobs
      .list()
      .filter((job) => pattern.test(String(job.key ?? "")))
      .map((job) => job.id);
  }

  function loopBusy(loopId: string): boolean {
    return jobs
      .list()
      .filter(
        (job) =>
          String(job.key ?? "").startsWith(`${loopId}-r`) &&
          /^\d+$/.test(String(job.key ?? "").slice(String(loopId).length + 2)),
      )
      .some((job) => !isFinished(job));
  }

  function purgeLoopEverywhere(loopId: string): void {
    const jobIds = roundJobIdsOf(loopId);
    loops.purge(loopId, jobIds);
    for (const id of jobIds) jobs.delete(id);
    try {
      history.removeLoopHistory(loopHistoryDir, loopId);
    } catch {}
    appendLog({ event: "loop-deleted", loop: loopId, jobs: jobIds.length });
  }

  async function runLoopRound(
    loop: LoopRecord,
    { trigger = "tick" }: { trigger?: string } = {},
  ): Promise<JobRecord> {
    const at = now();
    const round = Number(loop.lastRound ?? 0) + 1;
    const runId = roundKeyFor(loop.id, round);
    const header = roundTitle(loop, round);
    const lateMs = loopLateMs(loop, at);
    const promptFile = prompts.canonicalPromptPath(config.configDir, loop.id);
    const source = prompts.resolveLoopPrompt(promptFile);
    const ownerBot = loopBotId(loop);
    loopService.ensure(loop, at);
    const job = acceptJob(
      {
        key: runId,
        session: adapter.sessionFor(runId, ownerBot),
        dedupeId: runId,
        text: header,
        rootText: header,
        channel: null,
        messageId: null,
        thread: null,
        replyTo: null,
        attachments: [],
        botId: ownerBot,
      },
      {},
      { kind: "loop", chain: 0, dueAt: isoAt(at - lateMs), lateMs },
    );
    job.kind = "loop";
    job.chain = 0;
    job.dueAt = isoAt(at - lateMs);
    job.lateMs = lateMs;
    job.loop = {
      id: loop.id,
      title: loop.title ?? null,
      round,
      prompt: source.text ?? "",
      promptFile,
      dir: prompts.loopDir(config.configDir, loop.id),
      last: loopLastLine(loop),
      trigger,
      lateMs,
      botId: ownerBot,
    };
    loopService.rememberRound({ loopId: loop.id, round, jobId: job.id, startedAt: at });
    loopService.touch({ loopId: loop.id, round, runId, at });
    loop.lastRound = round;
    loop.lastRunId = runId;
    loop.lastRunAt = isoAt(at);
    loop.lastOutcome = null;
    loopService.save(loop);
    jobs.save(job);
    appendLog({ event: "loop-round", loop: loop.id, runId, job: job.id, trigger, lateMs });
    if (source.error) {
      job.status = "failed";
      job.error = source.error;
      job.loopRoundStatus = "failed";
      job.updatedAt = isoNow();
      jobs.save(job);
      appendLog({
        event: "prompt-source",
        loop: loop.id,
        runId,
        error: source.error,
        path: promptFile,
      });
      await finishRound(job);
      return job;
    }
    drainInbox();
    return job;
  }

  function throttleNotice(loopId: string = ""): void {
    const at = Date.parse(meta.get("loop_throttle_at") ?? "");
    const throttleMs = Number.isFinite(deps.loopThrottleMs)
      ? Number(deps.loopThrottleMs)
      : LOOP_THROTTLE_MS;
    if (Number.isFinite(at) && now() - at < throttleMs) return;
    const noticedAt = now();
    meta.set("loop_throttle_at", isoAt(noticedAt));
    notices
      .emit({
        head: messageText("N2002", noticedAt),
        text: String(loopId ?? ""),
        group: SYSTEM_GROUP,
        at: noticedAt,
      })
      .catch((error) => log("warn", "loop-throttle-notice", errorMessage(error)));
  }

  async function startDueLoops() {
    const at = now();
    let started = 0;
    for (const loop of loops.list()) {
      const reason = roundSkipReason({
        loop,
        nowMs: at,
        openJob: openRoundJob(loop),
        running: running.size,
        maxWorkers: adapter.maxWorkers,
        roundsLastHour: roundsInLastHour(meta.roundStamps(), at) + started,
        hourLimit: LOOP_ROUNDS_PER_HOUR,
      });
      if (reason === "throttled") {
        throttleNotice(loop.id);
        continue;
      }
      if (reason === "busy") {
        loop.lastSkipAt = isoAt(at);
        loopService.save(loop);
        appendLog({ event: "loop-skip", loop: loop.id, at: isoAt(at) });
        continue;
      }
      if (reason) continue;
      await runLoopRound(loop, { trigger: "tick" });
      started += 1;
    }
    return started;
  }

  async function finishRound(job: JobRecord): Promise<void> {
    const jobLoop = job.loop;
    if (!jobLoop) return;
    const loop = loops.get(jobLoop.id);
    const runId = roundKeyFor(jobLoop.id, jobLoop.round ?? 0);
    const messageId = convs.get(job.key)?.messageId ?? job.parts?.[0]?.messageId ?? null;
    const roundOk = job.loopRoundStatus !== "failed";
    const noop = Boolean(job.noop);
    const delivered = job.status === "done" && !noop;
    const outcome = noop && roundOk ? "noop" : roundOk && delivered && messageId ? "ok" : "failed";
    if (outcome === "failed" && !job.error) {
      job.error = roundOk
        ? delivered
          ? "no-message-id"
          : "reply-failed"
        : (job.loopRoundStatus ?? "failed");
      jobs.save(job);
    }
    if (loop) {
      loop.lastMessageId = messageId;
      loop.lastOutcome = outcome;
      // A round accepted before a `loop update --bot` belongs to the bot that ran it: its
      // failure must not land on the streak, or trip the pause, of the bot that replaced it.
      const roundBot = jobLoop.botId ?? loopBotId(loop);
      if (loopBotId(loop) === roundBot) {
        loop.failStreak = outcome === "failed" ? Number(loop.failStreak ?? 0) + 1 : 0;
        if (loop.failStreak >= 3 && loop.state === "armed") {
          loop.state = "paused";
          loopService.save(loop);
          const at = now();
          notices
            .emit({ head: messageText("N2001", at), text: loop.id, group: SYSTEM_GROUP, at })
            .catch((error) => log("warn", "loop-pause-notice", errorMessage(error)));
        }
      }
      loopService.save(loop);
    }
    history.appendRound(loopHistoryDir, jobLoop.id, {
      runId,
      loopId: jobLoop.id,
      round: jobLoop.round ?? 0,
      at: isoNow(),
      trigger: jobLoop.trigger,
      jobId: job.id,
      key: job.key,
      bot: jobLoop.botId ?? null,
      messageId,
      outcome,
      error: job.error ?? null,
      lateMs: jobLoop.lateMs ?? 0,
      output: truncateOutput(job.loopOutput ?? ""),
    });
  }

  return {
    loopLastLine,
    loopOfRound,
    roundTargetOf,
    openRoundJob,
    roundJobIdsOf,
    loopBusy,
    purgeLoopEverywhere,
    runLoopRound,
    throttleNotice,
    startDueLoops,
    finishRound,
  };
}

export class LoopRunner {
  private readonly impl: ReturnType<typeof createLoopRunnerImpl>;
  constructor(deps: LoopRunnerDeps) {
    this.impl = createLoopRunnerImpl(deps);
  }
  loopLastLine = (...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["loopLastLine"]>) =>
    this.impl.loopLastLine(...args);
  loopOfRound = (...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["loopOfRound"]>) =>
    this.impl.loopOfRound(...args);
  roundTargetOf = (...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["roundTargetOf"]>) =>
    this.impl.roundTargetOf(...args);
  openRoundJob = (...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["openRoundJob"]>) =>
    this.impl.openRoundJob(...args);
  roundJobIdsOf = (...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["roundJobIdsOf"]>) =>
    this.impl.roundJobIdsOf(...args);
  loopBusy = (...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["loopBusy"]>) =>
    this.impl.loopBusy(...args);
  purgeLoopEverywhere = (
    ...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["purgeLoopEverywhere"]>
  ) => this.impl.purgeLoopEverywhere(...args);
  runLoopRound = (...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["runLoopRound"]>) =>
    this.impl.runLoopRound(...args);
  throttleNotice = (
    ...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["throttleNotice"]>
  ) => this.impl.throttleNotice(...args);
  startDueLoops = (...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["startDueLoops"]>) =>
    this.impl.startDueLoops(...args);
  finishRound = (...args: Parameters<ReturnType<typeof createLoopRunnerImpl>["finishRound"]>) =>
    this.impl.finishRound(...args);
}

export type LoopSchedulerDeps = SchedulerDeps & LoopRunnerDeps;

export class LoopScheduler extends LoopRunner {
  private readonly schedule: ScheduleRuntime;

  constructor(deps: LoopSchedulerDeps) {
    super(deps);
    this.schedule = new ScheduleRuntime(deps);
  }

  migrateScheduledPrompts = (...args: Parameters<ScheduleRuntime["migrateScheduledPrompts"]>) =>
    this.schedule.migrateScheduledPrompts(...args);
  pruneSeen = (...args: Parameters<ScheduleRuntime["pruneSeen"]>) =>
    this.schedule.pruneSeen(...args);
  isScheduled = (...args: Parameters<ScheduleRuntime["isScheduled"]>) =>
    this.schedule.isScheduled(...args);
  scheduledBrief = (...args: Parameters<ScheduleRuntime["scheduledBrief"]>) =>
    this.schedule.scheduledBrief(...args);
  scheduledFields = (...args: Parameters<ScheduleRuntime["scheduledFields"]>) =>
    this.schedule.scheduledFields(...args);
  isScheduledLike = (...args: Parameters<ScheduleRuntime["isScheduledLike"]>) =>
    this.schedule.isScheduledLike(...args);
  promptPathFor = (...args: Parameters<ScheduleRuntime["promptPathFor"]>) =>
    this.schedule.promptPathFor(...args);
  writePromptFile = (...args: Parameters<ScheduleRuntime["writePromptFile"]>) =>
    this.schedule.writePromptFile(...args);
  recentlyScheduled = (...args: Parameters<ScheduleRuntime["recentlyScheduled"]>) =>
    this.schedule.recentlyScheduled(...args);
  callerChain = (...args: Parameters<ScheduleRuntime["callerChain"]>) =>
    this.schedule.callerChain(...args);
  scheduledTarget = (...args: Parameters<ScheduleRuntime["scheduledTarget"]>) =>
    this.schedule.scheduledTarget(...args);
  failScheduledRound = (...args: Parameters<ScheduleRuntime["failScheduledRound"]>) =>
    this.schedule.failScheduledRound(...args);
  fireDueJob = (...args: Parameters<ScheduleRuntime["fireDueJob"]>) =>
    this.schedule.fireDueJob(...args);
  scheduleJob = (...args: Parameters<ScheduleRuntime["scheduleJob"]>) =>
    this.schedule.scheduleJob(...args);
  findJobByName = (...args: Parameters<ScheduleRuntime["findJobByName"]>) =>
    this.schedule.findJobByName(...args);
  cancelScheduled = (...args: Parameters<ScheduleRuntime["cancelScheduled"]>) =>
    this.schedule.cancelScheduled(...args);
  startDueJobs = (...args: Parameters<ScheduleRuntime["startDueJobs"]>) =>
    this.schedule.startDueJobs(...args);
}
