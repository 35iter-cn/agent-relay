import { parseAt } from "../../domain/shared/time.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type { LoopHistoryPort, PromptRepositoryPort } from "../contracts/persistence.ts";
import type { LoopService } from "../services/loops.ts";
import { Loop } from "../../domain/loops/entity.ts";
import type { LoopRoundTracker } from "./loop-tracker.ts";
import type {
  AcceptJobFn,
  RoundLoop,
  ConversationStore,
  JobRecord,
  JobStore,
  LoopRecord,
  LoopStore,
  MetaStore,
} from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { Job } from "../../domain/jobs/entity.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { TurnEvent } from "../../domain/jobs/turn-machine.ts";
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

export interface LoopRunnerDepsClock {
  now: () => number;
  isoNow: () => string;
}

export interface LoopRunnerRuntimePort {
  runningCount(): number;
  setLoop(job: JobRecord, loop: RoundLoop): void;
}

export interface LoopRunnerDepsStores {
  jobs: JobStore;
  convs: ConversationStore;
  runtime: LoopRunnerRuntimePort;
  loops: LoopStore;
  meta: MetaStore;
  history: LoopHistoryPort;
  loopService: LoopService;
}

export interface LoopRunnerDepsFns {
  acceptJob: AcceptJobFn;
  route: (job: JobRecord, event: TurnEvent) => Promise<void>;
  tracker: LoopRoundTracker;
}

export interface LoopRunnerDepsPlatform {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  config: RelayConfig;
  log: Log;
  loopHistoryDir: string;
  loopThrottleMs?: number;
  notices: NoticePort;
  prompts: PromptRepositoryPort;
}

export interface LoopRunnerDeps {
  clock: LoopRunnerDepsClock;
  stores: LoopRunnerDepsStores;
  fns: LoopRunnerDepsFns;
  platform: LoopRunnerDepsPlatform;
}

export class LoopRunner {
  private acceptJob;
  private route;
  private history;
  private loopService;
  private tracker;
  private prompts;
  private adapter;
  private notices;
  private log;
  private appendLog;
  private isoNow;
  private now;
  private config;
  private loopHistoryDir;
  private jobs;
  private loops;
  private meta;
  loopLastLine;
  loopOfRound;
  roundTargetOf;
  finishRound;
  constructor(private readonly deps: LoopRunnerDeps) {
    this.acceptJob = this.deps.fns.acceptJob;
    this.route = this.deps.fns.route;
    this.history = this.deps.stores.history;
    this.loopService = this.deps.stores.loopService;
    this.tracker = this.deps.fns.tracker;
    this.prompts = this.deps.platform.prompts;
    this.adapter = this.deps.platform.adapter;
    this.notices = this.deps.platform.notices;
    this.log = this.deps.platform.log;
    this.appendLog = this.deps.platform.appendLog;
    this.isoNow = this.deps.clock.isoNow;
    this.now = this.deps.clock.now;
    this.config = this.deps.platform.config;
    this.loopHistoryDir = this.deps.platform.loopHistoryDir;
    this.jobs = this.deps.stores.jobs;
    this.loops = this.deps.stores.loops;
    this.meta = this.deps.stores.meta;
    const tracker = this.tracker;
    this.loopLastLine = tracker.loopLastLine;
    this.loopOfRound = tracker.loopOfRound;
    this.roundTargetOf = tracker.roundTargetOf;
    this.finishRound = tracker.finishRound;
  }
  openRoundJob = (loop: LoopRecord): JobRecord | null => {
    if (!loop?.lastRunId) return null;
    const job = this.jobs.findByDedupe(loop.lastRunId);
    return job && !isFinished(job) ? job : null;
  };
  roundJobIdsOf = (loopId: string): string[] => {
    const pattern = new RegExp(`^${String(loopId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-r\\d+$`);
    return this.jobs
      .list()
      .filter((job) => pattern.test(String(job.key ?? "")))
      .map((job) => job.id);
  };
  loopBusy = (loopId: string): boolean => {
    return this.jobs
      .list()
      .filter(
        (job) =>
          String(job.key ?? "").startsWith(`${loopId}-r`) &&
          /^\d+$/.test(String(job.key ?? "").slice(String(loopId).length + 2)),
      )
      .some((job) => !isFinished(job));
  };
  purgeLoopEverywhere = (loopId: string): void => {
    const jobIds = this.roundJobIdsOf(loopId);
    this.loops.purge(loopId, jobIds);
    for (const id of jobIds) this.jobs.delete(id);
    try {
      this.history.removeLoopHistory(this.loopHistoryDir, loopId);
    } catch {}
    this.appendLog({ event: "loop-deleted", loop: loopId, jobs: jobIds.length });
  };
  runLoopRound = async (
    loop: LoopRecord,
    { trigger = "tick" }: { trigger?: string } = {},
  ): Promise<JobRecord> => {
    const at = this.now();
    const round = Number(loop.lastRound ?? 0) + 1;
    const runId = roundKeyFor(loop.id, round);
    const header = roundTitle(loop, round);
    const lateMs = loopLateMs(loop, at);
    const promptFile = this.prompts.canonicalPromptPath(this.config.configDir, loop.id);
    const source = this.prompts.resolveLoopPrompt(promptFile);
    const ownerBot = loopBotId(loop);
    this.loopService.ensure(loop, at);
    const job = this.acceptJob(
      {
        key: runId,
        session: this.adapter.sessionFor(runId, ownerBot),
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
    const loopBlob = {
      id: loop.id,
      title: loop.title ?? null,
      round,
      prompt: source.text ?? "",
      promptFile,
      dir: this.prompts.loopDir(this.config.configDir, loop.id),
      last: this.loopLastLine(loop),
      trigger,
      lateMs,
      botId: ownerBot,
    };
    new Job(job).attachLoop(loopBlob);
    this.deps.stores.runtime.setLoop(job, loopBlob);
    this.loopService.rememberRound({
      loopId: loop.id,
      round,
      jobId: job.id,
      startedAt: at,
      trigger,
      lateMs,
    });
    this.loopService.touch({ loopId: loop.id, round, runId, at });
    new Loop(loop).recordRound({ round, runId, at: isoAt(at) });
    this.loopService.save(loop);
    this.jobs.save(job);
    this.appendLog({ event: "loop-round", loop: loop.id, runId, job: job.id, trigger, lateMs });
    if (source.error) {
      new Job(job).fail({ error: source.error, loopRoundStatus: "failed", at: this.isoNow() });
      this.jobs.save(job);
      this.appendLog({
        event: "prompt-source",
        loop: loop.id,
        runId,
        error: source.error,
        path: promptFile,
      });
      await this.finishRound(job);
      return job;
    }
    await this.route(job, { type: "start-now" });
    return job;
  };
  throttleNotice = (loopId: string = ""): void => {
    const at = parseAt(this.meta.get("loop_throttle_at"));
    const throttleMs = Number.isFinite(this.deps.platform.loopThrottleMs)
      ? Number(this.deps.platform.loopThrottleMs)
      : LOOP_THROTTLE_MS;
    if (at != null && this.now() - at < throttleMs) return;
    const noticedAt = this.now();
    this.meta.set("loop_throttle_at", isoAt(noticedAt));
    this.notices
      .emit({
        head: messageText("N2002", noticedAt),
        text: String(loopId ?? ""),
        group: SYSTEM_GROUP,
        at: noticedAt,
      })
      .catch((error) => this.log("warn", "loop-throttle-notice", errorMessage(error)));
  };
  startDueLoops = async () => {
    const at = this.now();
    let started = 0;
    for (const loop of this.loops.list()) {
      const reason = roundSkipReason({
        loop,
        nowMs: at,
        openJob: this.openRoundJob(loop),
        running: this.deps.stores.runtime.runningCount(),
        maxWorkers: this.adapter.maxWorkers,
        roundsLastHour: roundsInLastHour(this.meta.roundStamps(), at) + started,
        hourLimit: LOOP_ROUNDS_PER_HOUR,
      });
      if (reason === "throttled") {
        this.throttleNotice(loop.id);
        continue;
      }
      if (reason === "busy") {
        new Loop(loop).markSkipped(isoAt(at));
        this.loopService.save(loop);
        this.appendLog({ event: "loop-skip", loop: loop.id, at: isoAt(at) });
        continue;
      }
      if (reason) continue;
      await this.runLoopRound(loop, { trigger: "tick" });
      started += 1;
    }
    return started;
  };
}
