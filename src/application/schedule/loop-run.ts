import type { NoticePort } from "../contracts/notice.ts";
import type { LoopHistoryPort, PromptRepositoryPort } from "../contracts/persistence.ts";
import type { LoopService } from "../services/loops.ts";
import { ScheduleRuntime, type SchedulerDeps } from "./schedule-job.ts";
import type { LoopRoundTracker } from "./loop-tracker.ts";
import type {
  AcceptJobFn,
  ConversationStore,
  JobRecord,
  JobStore,
  LoopRecord,
  LoopStore,
  MetaStore,
  RunningSet,
} from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { LOOP_THROTTLE_MS } from "../shared/limits.ts";
import { messageText } from "../../domain/replies.ts";
import { loopBotId } from "../../domain/loops/model.ts";
import {
  LOOP_ROUNDS_PER_HOUR,
  loopLateMs,
  roundSkipReason,
  roundsInLastHour,
} from "../../domain/loops/schedule.ts";
import { roundKeyFor, roundTitle } from "../../domain/loops/round.ts";
import { isoAt } from "../../domain/shared/time.ts";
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
  tracker: LoopRoundTracker;
  prompts: PromptRepositoryPort;
}

function createLoopRunnerImpl(deps: LoopRunnerDeps) {
  const { acceptJob, drainInbox } = deps;
  const {
    history,
    loopService,
    tracker,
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
    loops,
    meta,
  } = deps;

  const { loopLastLine, loopOfRound, roundTargetOf, finishRound } = tracker;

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
