import { extractMedia } from "./infra/fs/media.ts";
import { expandAttachments } from "./infra/fs/attachments.ts";
import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendDailyJsonl } from "./infra/logging/log.ts";
import { log, setLog, type Log } from "./application/shared/log.ts";
import {
  CONVERSATION_RELOAD_IDLE_MS,
  LOOP_NOTICE_MAX,
  LOOP_NOTICE_MS,
  LOOP_PARK_MS,
  LOOP_RENOTICE_MS,
  LOOP_THROTTLE_MS,
  POOL_FIRST_FRAME_MS,
  RESTART_SETTLE_MS,
  RESTART_WAIT_MS,
  STALL_CHECK_MS,
  STALL_SILENCE_MS,
  STALL_TOOL_MS,
  SYNTHETIC_SETTLE_MS,
  SYNTHETIC_TOOL_MAX_MS,
  WORKER_IDLE_MS,
} from "./application/shared/limits.ts";
import { isoAt, parseAt } from "./domain/shared/time.ts";
import { ensurePrivateDir, fileMtimeMs } from "./infra/fs/fs.ts";
import { readSessionSignal } from "./adapters/workers/signals.ts";
import { readBootId } from "./infra/process/boot.ts";
import { readProcStartTicks } from "./adapters/shared/proc.ts";
import { locateTranscript } from "./adapters/shared/transcript-locate.ts";
import { openStateDb } from "./infra/sqlite/db.ts";
import { createRepositories } from "./adapters/persistence/repositories.ts";
import { createUnitOfWork } from "./adapters/persistence/unit-of-work.ts";
import { createNoticeTargetPort } from "./adapters/slack/notice-target.ts";
import { createCommandFilePort } from "./infra/fs/command-queue.ts";
import { workerEnvWithShim } from "./adapters/workers/relay-bin.ts";
import { importLegacyLedger } from "./adapters/persistence/round-history.ts";
import { pruneOldFiles } from "./infra/fs/retention.ts";
import { NoticeService } from "./application/services/notice.ts";
import { JobService } from "./application/services/jobs.ts";
import { BusySupport } from "./application/services/busy.ts";
import { ScheduleSupport } from "./application/schedule/schedule-support.ts";
import { LoopRoundTracker } from "./application/schedule/loop-tracker.ts";
import { ThreadService } from "./application/services/threads.ts";
import { LoopService } from "./application/services/loops.ts";
import { SoulService } from "./application/services/souls.ts";
import { loopBotId } from "./domain/loops/model.ts";
import { PromptLibraryService } from "./application/services/prompt-library.ts";
import { createPromptStore } from "./adapters/persistence/prompt-files.ts";
import { ActorState } from "./application/actors/actor-state.ts";
import { ActorSupervisor } from "./application/actors/actor-supervisor.ts";
import { ActorEffects } from "./application/actors/actor-effects.ts";
import { turnEffects } from "./application/actors/turn-effects.ts";
import type { TurnEffectPorts } from "./application/actors/turn-effects.ts";
import { ConversationActor } from "./application/actors/conversation-actor.ts";
import { TurnAdmission } from "./application/actors/admission.ts";
import { DELIVERY_BACKOFF_MS, SYSTEM_GROUP } from "./application/shared/consts.ts";
import { identifierLine, roundStartedAt } from "./application/shared/job-labels.ts";
import { isConversationCategory, isFinished, kindOf } from "./domain/jobs/model.ts";
import type { TurnEvent } from "./domain/jobs/turn-machine.ts";
import { messageText } from "./domain/replies.ts";
import { errorCode, errorMessage } from "./domain/shared/errors.ts";
import { CommandService } from "./application/commands/command-handle.ts";
import { DeliveryRuntime } from "./application/delivery/delivery-deliver.ts";
import { RestartService } from "./application/recovery/restart-handle.ts";
import { LoopRunner } from "./application/schedule/loop-run.ts";
import { ScheduleRuntime } from "./application/schedule/schedule-job.ts";
import { makeTurnStop } from "./application/actors/turn-stop.ts";
import { makeActorTurn } from "./application/actors/inbound-accept.ts";
import { TurnActivity } from "./application/actors/turn-activity.ts";
import { TurnProgress } from "./application/actors/turn-progress.ts";
import { TurnState } from "./application/actors/turn-state.ts";
import { StallWatch } from "./application/actors/turn-stall-watch.ts";
import { LoopHealth } from "./application/actors/turn-loop-health.ts";
import { WorkersRuntime } from "./application/actors/workers.ts";
import { WorkerRuntime } from "./application/actors/worker-runtime.ts";
import { BootRecovery } from "./application/recovery/boot-recover.ts";
import { StatePrune } from "./application/recovery/state-prune.ts";
import type { PlatformAdapter, SessionStop } from "./application/contracts/messaging.ts";
import type { RelayConfig } from "./application/contracts/config.ts";
import { systemTimers } from "./infra/time/timers.ts";
import type { ConversationRecord } from "./domain/threads/types.ts";
import type {
  JobLike,
  JobRecord,
  RuntimeDeps,
  SpawnFn,
  TurnInbound,
} from "./application/contracts/runtime.ts";
import type { PromptLibrary } from "./application/contracts/prompts.ts";
import type { SqliteDb } from "./storage.ts";
import { AutoUpgrade } from "./application/recovery/auto-upgrade.ts";
import type { UpgradeHost } from "./application/contracts/upgrade.ts";

export interface CoreDeps extends RuntimeDeps {
  now?: () => number;
  instanceId?: string;
  spawn?: SpawnFn;
  readStartTicks?: (pid: unknown) => string | null;
  readBootId?: () => string | null;
  kill?: (target: number, signal?: NodeJS.Signals) => unknown;
  probeAlive?: (pid: unknown) => boolean;
  log?: Log;
  stallGraceMs?: number;
  exit?: (code: number) => void;
  timings?: Record<string, number>;
  restart?: { waitMs?: number; settleMs?: number };
  deliveryRetryMs?: number;
  deliveryBackoffMs?: number[];
  db?: SqliteDb | null;
  repos?: ReturnType<typeof createRepositories> | null;
  notices?: NoticeService;
  prompts?: PromptLibrary;
  workerIdleMs?: number;
  reloadIdleMs?: number;
  syntheticSettleMs?: number;
  loopThrottleMs?: number;
  backlogLimit?: number;
  upgradeHost?: UpgradeHost | null;
}

export function createCore({
  adapter,
  config,
  deps = {},
}: {
  adapter: PlatformAdapter;
  config: RelayConfig;
  deps?: CoreDeps;
}) {
  const now = deps.now ?? (() => Date.now());
  const timers = systemTimers();
  const instanceId = deps.instanceId ?? randomUUID();
  const spawn = deps.spawn ?? spawnProcess;
  const readStartTicks = deps.readStartTicks ?? readProcStartTicks;
  const readBootIdImpl = deps.readBootId ?? readBootId;
  const kill =
    deps.kill ?? ((target: number, signal?: NodeJS.Signals) => process.kill(target, signal));
  const probeAlive =
    deps.probeAlive ??
    ((pid: unknown) => {
      if (!pid) return false;
      try {
        process.kill(Number(pid), 0);
        return true;
      } catch (error) {
        return errorCode(error) === "EPERM";
      }
    });
  if (deps.log) setLog(deps.log);
  const stallGraceMs = deps.stallGraceMs ?? 5_000;
  const exitProcess = deps.exit ?? ((code: number) => process.exit(code));
  const timings = {
    stallMs: STALL_SILENCE_MS,
    toolStallMs: STALL_TOOL_MS,
    checkMs: STALL_CHECK_MS,
    firstFrameMs: POOL_FIRST_FRAME_MS,
    syntheticToolMaxMs: SYNTHETIC_TOOL_MAX_MS,
    loopNoticeMs: LOOP_NOTICE_MS,
    loopRenoticeMs: LOOP_RENOTICE_MS,
    loopNoticeMax: LOOP_NOTICE_MAX,
    loopParkMs: LOOP_PARK_MS,
    ...(deps.timings ?? {}),
  };
  const restartOpts = {
    waitMs: RESTART_WAIT_MS,
    settleMs: RESTART_SETTLE_MS,
    ...(deps.restart ?? {}),
  };
  const deliveryRetryMs = Number(deps.deliveryRetryMs);
  const deliveryBackoff = Number.isFinite(deliveryRetryMs)
    ? DELIVERY_BACKOFF_MS.map(() => deliveryRetryMs)
    : Array.isArray(deps.deliveryBackoffMs)
      ? deps.deliveryBackoffMs
      : DELIVERY_BACKOFF_MS;
  const stateDbFile = deps.db
    ? null
    : typeof config.stateDb === "function"
      ? config.stateDb()
      : (config.stateDb ?? null);
  const db = deps.db ?? openStateDb(stateDbFile ?? join(config.configDir, "relay-slack.db"));
  const reloadIdleMs = Number.isFinite(deps.reloadIdleMs)
    ? Number(deps.reloadIdleMs)
    : CONVERSATION_RELOAD_IDLE_MS;
  const repos = deps.repos ?? createRepositories(db, { reloadIdleMs });
  const { jobs, convs, loops, seen, meta, restart: restartRepo, notices: noticeRepo } = repos;
  const loopHistoryDir = config.loopHistoryDir ?? join(config.configDir, "loops");
  try {
    const backfilled = importLegacyLedger(db, loopHistoryDir);
    if (backfilled > 0) log("info", "ledger-backfilled", `rounds=${backfilled}`);
  } catch (error) {
    log("warn", "ledger-backfill", errorMessage(error));
  }
  const notices = deps.notices ?? new NoticeService({ store: noticeRepo, adapter, now });
  const prompts =
    deps.prompts ??
    new PromptLibraryService({
      store: createPromptStore({ dir: config.promptsDir, userDir: config.userPromptsDir }),
      dir: config.promptsDir,
      userDir: config.userPromptsDir,
      cli: config.cli,
      configDir: config.configDir,
    });
  const workerIdleMs = Number.isFinite(deps.workerIdleMs)
    ? Number(deps.workerIdleMs)
    : WORKER_IDLE_MS;
  const syntheticSettleMs = Number.isFinite(deps.syntheticSettleMs)
    ? Number(deps.syntheticSettleMs)
    : SYNTHETIC_SETTLE_MS;
  const loopThrottleMs = Number.isFinite(deps.loopThrottleMs)
    ? Number(deps.loopThrottleMs)
    : LOOP_THROTTLE_MS;
  const logDir = join(config.logDir, adapter.name);
  const commandDir = config.commandDir();
  ensurePrivateDir(logDir);
  ensurePrivateDir(commandDir);

  const isoNow = () => isoAt(now());
  const backlogLimit = Number(deps.backlogLimit ?? 200);

  function appendLog(record: Record<string, unknown>): void {
    appendDailyJsonl(logDir, record, { now });
  }

  function sessionBound(entry: ConversationRecord | null | undefined): boolean {
    return Boolean(entry?.agentSessionId || entry?.harnessSessionFile);
  }

  function latestJobFor(key: string) {
    return jobs.latestForKey(key);
  }

  function botIdOfJob(job: JobLike | null | undefined): string {
    if (job?.inbound?.botId) return String(job.inbound.botId);
    if (job?.loop?.id) {
      const loop = loops.get(job.loop.id);
      if (loop) return loopBotId(loop);
    }
    const match = String(job?.key ?? "").match(/^slack-\d+-([a-z][a-z0-9-]{0,15})$/);
    return match?.[1] ?? "pi";
  }

  const unitOfWork = createUnitOfWork(db);
  const jobService = new JobService({ isoNow, jobs, unitOfWork });
  const threadService = new ThreadService({ convs, unitOfWork });
  const loopService = new LoopService({ loops, loopsRepo: loops, meta });
  const soulService = new SoulService(repos.souls);
  const addressesPort = repos.addresses;
  const conversationsPort = repos.conversations;
  const historyPort = repos.history;
  const promptPort = repos.prompts;
  const steersPort = repos.steers;
  const commandFilePort = createCommandFilePort();
  const noticeTargetPort = createNoticeTargetPort();
  const attachmentsPort = { expandAttachments };
  const mediaPort = { extractMedia };

  let supervisors: ActorSupervisor | null = null;

  const restart = new RestartService({
    jobs,
    restartRepo,
    notices,
    appendLog,
    now,
    isoNow,
    exitProcess,
    restartOpts,
    timers,
  });

  const turnState = new TurnState({ appendLog, isoNow, jobs, now });
  const busy = new BusySupport({
    adapter,
    addresses: addressesPort,
    convs,
    isoNow,
    jobs,
    runtime: { workerFor: (key) => supervisors?.workerFor(key) },
  });
  const delivery = new DeliveryRuntime({
    clock: {
      isoNow,
      now,
      timers,
    },
    stores: {
      loops,
      runtime: {
        rememberText: (key, text) => supervisors?.rememberText(key, text),
        lastTextFor: (key) => supervisors?.lastTextFor(key),
        loopFor: (job) => supervisors?.loopFor(job) ?? job.loop ?? null,
      },
      jobs,
      convs,
      noticeRepo,
    },
    ops: {
      route: (job: JobRecord, event: TurnEvent) => routeEvent(job.key, job.id, event),
      latestJobFor,
      deliveryBackoff,
      clearProgress: (job) => supervisors?.peek(job.key)?.clearProgress(job),
      keyIsBusy: busy.keyIsBusy,
    },
    platform: {
      mediaPort,
      adapter,
      notices,
      appendLog,
      botIdOfJob,
    },
  });
  const workerRuntime = new WorkerRuntime({
    sessions: repos.workerSessions,
    workerEnv: () => workerEnvWithShim(config.configDir),
  });
  const support = new ScheduleSupport({ prompts: promptPort, seen, clock: { now } });
  const tracker = new LoopRoundTracker({
    clock: {
      isoNow,
      now,
    },
    stores: {
      runtime: {
        loopFor: (job) => supervisors?.loopFor(job) ?? job.loop ?? null,
        clearLoop: (job) => supervisors?.clearLoop(job),
      },
      convs,
      history: historyPort,
      jobs,
      loopService,
      loops,
    },
    platform: {
      appendLog,
      config,
      notices,
      prompts: promptPort,
    },
  });
  const turnActivity = new TurnActivity({
    conversations: convs,
    files: { readSignal: readSessionSignal, mtimeMs: fileMtimeMs },
    // No stored path any more: a live round keeps the handle its harness reported in memory, and anything
    // after a restart resolves the transcript from the job's session id per that runtime's layout.
    transcriptFor: (key) => {
      const sid = convs.get(key)?.agentSessionId ?? null;
      if (!sid) return null;
      const bot = String(botIdOfJob(latestJobFor(key)) ?? "");
      const agent = String(config.bots?.[bot]?.agent ?? "");
      return locateTranscript({ agent, sessionId: sid, home: config.home })?.path ?? null;
    },
  });
  const stallWatch = new StallWatch({
    activity: turnActivity,
    appendLog,
    botIdOfJob,
    isoNow,
    jobs,
    notices,
    now,
    timings,
  });
  const loopHealth = new LoopHealth({
    activity: turnActivity,
    appendLog,
    botIdOfJob,
    isoNow,
    jobs,
    notices,
    now,
    terminate: (key, code, job) =>
      supervisors ? supervisors.terminate(key, code, job) : Promise.resolve("absent"),
    timings,
  });
  const admission = new TurnAdmission({
    jobs,
    convs,
    seen,
    unitOfWork,
    isoNow,
    now,
    backlogLimit,
    notices,
    appendLog,
    pruneSeen: support.pruneSeen,
  });

  function routeEvent(key: string, jobId: unknown, event: TurnEvent): Promise<void> {
    return supervisors!.sendForJob(String(jobId), key, event);
  }

  function requestDrain(): void {
    if (!supervisors) return;
    while (supervisors.runningCount() < adapter.maxWorkers) {
      const pick = jobs.queued(now()).find((job) => {
        if (job.waitFor === "settled") return false;
        if (supervisors!.isJobRunning(job.id)) return false;
        if (supervisors!.isKeyRunning(job.key)) return false;
        const retryAt = parseAt(job.retryAt);
        if (retryAt != null && retryAt > now()) return false;
        return !busy.keyIsBusy(job.key, job);
      });
      if (!pick) return;
      supervisors.startJob(pick);
    }
  }

  const createActor = (key: string): ConversationActor => {
    const state = new ActorState(addressesPort);
    const progress = new TurnProgress({ adapter, isoNow, jobs });
    const workersModule = new WorkersRuntime({
      clock: {
        now,
        timers,
        timings,
        workerIdleMs,
        syntheticSettleMs,
        isoNow,
        instanceId,
      },
      stores: {
        deps,
        runtime: state,
        jobs,
        convs,
      },
      ops: {
        workerRuntime,
        drainInbox: requestDrain,
        keyIsBusy: busy.keyIsBusy,
        probe: busy.probe,
        releaseWaiter: busy.releaseWaiter,
        deliver: delivery.deliver,
        spawn,
        startProgress: (job) => progress.startProgress(job),
        clearProgress: (job) => progress.clearProgress(job),
      },
      platform: {
        adapter,
        config,
        appendLog,
        botIdOfJob,
      },
    });
    const armStallTimer = (job: JobRecord): void => {
      const timer = timers.setInterval(() => {
        stallWatch
          .checkStall(job)
          .then(() => loopHealth.checkLoopHealth(job))
          .catch((error) => log("warn", "stall", errorMessage(error)));
      }, timings.checkMs);
      timer.unref?.();
      state.setStallTimer(key, timer);
    };
    const disarmStallTimer = (): void => {
      const handle = state.stallTimerFor(key);
      if (handle) timers.clearInterval(handle);
      state.clearStallTimer(key);
    };
    const stop = makeTurnStop({
      clock: {
        timers,
        isoNow,
        now,
      },
      stores: {
        runtime: state,
        jobs,
        convs,
      },
      ops: {
        clearProgress: (job) => progress.clearProgress(job),
        clearSyntheticBuffer: workersModule.clearSyntheticBuffer,
        clearTurnWaiting: (job) => turnState.clearTurnWaiting(job),
        dropQueued: delivery.dropQueued,
        isScheduled: support.isScheduled,
        latestJobFor,
        loopOfRound: tracker.loopOfRound,
        notRunningText: delivery.notRunningText,
        stallGraceMs,
      },
      platform: {
        addresses: addressesPort,
        replyToJob: delivery.replyToJob,
        sendContext: delivery.sendContext,
        kill,
        probeAlive,
        appendLog,
        notices,
        prompts,
        botIdOfJob,
        adapter,
      },
    });
    const turn = makeActorTurn({
      clock: {
        now,
        timers,
        instanceId,
        timings,
        workerIdleMs,
        syntheticSettleMs,
        isoNow,
        reloadIdleMs,
        backlogLimit,
      },
      stores: {
        conversations: conversationsPort,
        souls: soulService,
        steers: steersPort,
        jobs,
        convs,
        seen,
      },
      flow: {
        emitResult: (resultKey, jobId, event) => routeEvent(resultKey, jobId, event),
        clearProgress: (job) => progress.clearProgress(job),
        markTurnStarted: (job) => turnState.markTurnStarted(job),
        markTurnWaiting: (job) => turnState.markTurnWaiting(job),
        startProgress: (job) => progress.startProgress(job),
        runtime: state,
        hasProgress: (jobId) => progress.has(jobId),
      },
      lifecycle: {
        acquireWorker: workersModule.acquireWorker,
        armStallTimer,
        clearSyntheticBuffer: workersModule.clearSyntheticBuffer,
        clearTurnWaiting: (job) => turnState.clearTurnWaiting(job),
        disarmStallTimer,
        scheduleIdleClose: workersModule.scheduleIdleClose,
      },
      delivery: {
        deliver: delivery.deliver,
        deliverRound: delivery.deliverRound,
        finishRound: tracker.finishRound,
        loopOfRound: tracker.loopOfRound,
        rememberDeliveryCtx: workersModule.rememberDeliveryCtx,
        roundTargetOf: tracker.roundTargetOf,
        settleRoundDelivery: delivery.settleRoundDelivery,
      },
      platform: {
        attachments: attachmentsPort,
        adapter,
        config,
        notices,
        prompts,
        appendLog,
        botIdOfJob,
      },
      rules: {
        isScheduledLike: support.isScheduledLike,
        pruneSeen: support.pruneSeen,
        scheduledBrief: support.scheduledBrief,
        scheduledFields: support.scheduledFields,
        deps,
        sessionBound,
        readStartTicks,
      },
      bindings: {
        addresses: addressesPort,
        unitOfWork,
        jobService,
        threadService,
        admission,
        requestDrain,
        interrupt: stop.interrupt,
      },
    });
    const settleCleanup = (job: { id: unknown; key: string }): void => {
      disarmStallTimer();
      state.dropChild(job.key);
      state.clearNote(job.id);
      state.clearInbound(job.id);
    };
    const closeSession = (): void => {
      disarmStallTimer();
      const worker = state.workerFor(key);
      if (worker && !worker.exited()) void worker.close().catch(() => {});
      state.dropWorker(key);
      state.dropChild(key);
      state.clearHandler(key);
      state.deliveryFor(key)?.off?.();
      state.dropDelivery(key);
    };
    const effectPorts: TurnEffectPorts = {
      promptWorker: async (job) => {
        const record = jobs.get(String(job.id));
        if (record && !isFinished(record)) turn.executeWorker(record);
      },
      steerWorker: async (job, inbound) => {
        const record = jobs.get(String(job.id));
        if (!record) return;
        await turn.steerIntoRunning(
          { ...inbound, key: record.key, dedupeId: inbound.dedupeId },
          kindOf(record),
        );
      },
      deliverParts: async (job, delivered) => {
        const record = jobs.get(String(job.id));
        if (!record) return;
        settleCleanup(record);
        appendLog({
          event: "done",
          job: record.id,
          key: record.key,
          session: record.session,
          code: record.code ?? null,
          elapsedMs: now() - roundStartedAt(record),
        });
        if (tracker.roundTargetOf(record))
          await delivery.settleRoundDelivery(record, delivered ?? false);
        else if (isConversationCategory(record)) {
          const outcome = await delivery.deliver(record);
          if (!outcome.failed) return { type: "delivery-settled" };
          return { type: "delivery-failed", retryable: outcome.retryable };
        } else await delivery.deliverRound(record);
        if (kindOf(record) === "loop") await tracker.finishRound(record);
      },
      clearProgress: async (job) => {
        const record = jobs.get(String(job.id));
        if (!record) return;
        settleCleanup(record);
        appendLog({
          event: "done",
          job: record.id,
          key: record.key,
          session: record.session,
          code: record.code ?? null,
          elapsedMs: now() - roundStartedAt(record),
          handled: true,
        });
        await progress.clearProgress(record);
      },
      emitNotice: async (code, subject) => {
        const record = latestJobFor(subject);
        try {
          await notices.emit({
            head: messageText(code, now()),
            text: record
              ? identifierLine(record, state.loopFor(record.id) ?? record.loop)
              : subject,
            group: SYSTEM_GROUP,
            botId: botIdOfJob(record),
            at: now(),
          });
        } catch (error) {
          log("warn", "round-terminated-notice", errorMessage(error));
        }
      },
      finishLoopRound: async (job) => {
        const record = jobs.get(String(job.id));
        if (!record) return;
        settleCleanup(record);
        await tracker.finishRound(record);
      },
      drainInbox: () => requestDrain(),
      closeSession: async () => closeSession(),
    };
    return new ConversationActor(key, {
      state,
      jobs,
      turn,
      stop,
      facts: (job) => ({
        now: now(),
        prompt: null,
        chunkLimit: adapter.chunkLimit,
        retryIntervalMs: delivery.retryPolicy(job).intervalMs,
        retryWindowLeftMs: delivery.deliveryRetryWindowLeft(job),
      }),
      observe: (job) => {
        if (job.status === "retrying" && job.deliveryRetryAt)
          appendLog({
            event: "delivery-retry-scheduled",
            job: job.id,
            key: job.key,
            at: job.deliveryRetryAt,
          });
        else if (job.status === "failed" && job.error === "reply-failed")
          return delivery.announceUndelivered(job);
      },
      clock: { now },
      timers,
      effects: new ActorEffects(turnEffects(effectPorts)),
      instanceId,
      clearProgress: (job) => progress.clearProgress(job),
    });
  };

  supervisors = new ActorSupervisor({
    create: createActor,
    jobs,
    kill,
    probeAlive,
    timers,
    now,
    stallGraceMs,
  });

  const scheduleDeps = {
    clock: {
      isoNow,
      now,
    },
    stores: {
      conversations: conversationsPort,
      history: historyPort,
      loopService,
      support,
      runtime: {
        runningCount: () => supervisors?.runningCount() ?? 0,
        setLoop: (job: JobRecord, loop: NonNullable<JobRecord["loop"]>) =>
          supervisors?.rememberLoop(job, loop),
      },
      jobs,
      convs,
      loops,
      seen,
      meta,
      noticeRepo,
    },
    fns: {
      tracker,
      selfChain: () => process.env.AGENT_RELAY_SELF_CHAIN,
      acceptJob: admission.acceptJob,
      keyIsBusy: busy.keyIsBusy,
      steerIntoRunning: (
        inbound: TurnInbound,
        kind: Parameters<ActorSupervisor["steerIntoRunning"]>[1],
      ) => supervisors!.steerIntoRunning(inbound, kind),
      route: (job: JobRecord, event: TurnEvent) => routeEvent(job.key, job.id, event),
    },
    platform: {
      prompts: promptPort,
      adapter,
      notices,
      appendLog,
      config,
      sessionBound,
      botIdOfJob,
      loopThrottleMs,
    },
  };
  const loopRunner = new LoopRunner(scheduleDeps);
  const scheduleRuntime = new ScheduleRuntime(scheduleDeps);

  const commands: CommandService = new CommandService({
    clock: {
      now,
      isoNow,
    },
    stores: {
      commandFiles: commandFilePort,
      conversations: conversationsPort,
      noticeTargets: noticeTargetPort,
      prompts: promptPort,
      souls: soulService,
      jobs,
      loops,
      convs,
      restartRepo,
    },
    ops: {
      cancelJob: (input) => supervisors!.cancelJob({ job: input.job ?? null }),
      restartJob: (input) => supervisors!.restartJob({ job: input.job ?? null, text: input.text }),
      cancelRestart: restart.cancelRestart,
      requestRestart: restart.requestRestart,
      redeliver: delivery.redeliver,
      cancelScheduled: scheduleRuntime.cancelScheduled,
      scheduleJob: scheduleRuntime.scheduleJob,
      runLoopRound: loopRunner.runLoopRound,
      openRoundJob: loopRunner.openRoundJob,
      loopBusy: loopRunner.loopBusy,
      purgeLoopEverywhere: loopRunner.purgeLoopEverywhere,
      exitProcess,
    },
    platform: {
      adapter,
      config,
      notices,
      appendLog,
      commandDir,
    },
  });

  const bootRecovery = new BootRecovery({
    clock: {
      now,
      isoNow,
    },
    stores: {
      jobs,
      loops,
      meta,
    },
    ops: {
      schedule: {
        migrateScheduledPrompts: () => scheduleRuntime.migrateScheduledPrompts(),
        loopBusy: (id) => loopRunner.loopBusy(id),
        purgeLoopEverywhere: (id) => loopRunner.purgeLoopEverywhere(id),
      },
      route: (job: JobRecord, event: TurnEvent) => routeEvent(job.key, job.id, event),
      stop: {
        interrupt: (job, opts) => supervisors!.interrupt(job, opts),
        reapWorker: (pid) => supervisors!.reapWorker(pid),
        spawnSuccessor: (job, key, text) => supervisors!.spawnSuccessor(job, key, text),
      },
      delivery,
      restart,
    },
    platform: {
      notices,
      adapter,
      appendLog,
      instanceId,
      readStartTicks,
      probeAlive,
      kill,
      readBootIdImpl,
    },
  });
  const statePrune = new StatePrune({
    now,
    logDir,
    commandDir,
    adapter,
    prune: { pruneOldFiles },
  });
  const autoUpgrade = deps.upgradeHost
    ? new AutoUpgrade({ host: deps.upgradeHost, restart, restartRepo, now, appendLog })
    : null;
  const stopSession = async ({ channel, thread, botId }: SessionStop) => {
    const key = adapter.sessionFor(thread, botId);
    const activeId = convs.get(key)?.activeJob ?? null;
    const targets = jobs
      .list()
      .filter((job) => job && job.key === key && !isFinished(job) && job.status !== "scheduled")
      .sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId));
    appendLog({
      event: "session-stop-request",
      channel,
      thread,
      botId,
      key,
      jobs: targets.map((job) => job.id),
    });
    for (const job of targets) await supervisors!.cancelJob({ job: job.id });
    if (!targets.length)
      await adapter.onProgressDone({
        key,
        channel,
        thread,
        replyTo: thread,
        botId,
        progress: { mode: "agent_session" },
      });
  };
  return {
    repos,
    checkUpgrade: async () => (autoUpgrade ? autoUpgrade.tick() : "off"),
    handle: (inbound: TurnInbound) => supervisors!.accept(inbound.key, inbound),
    recover: () => bootRecovery.recover(),
    onReady: () => bootRecovery.onReady(),
    stopSession,
    cancel: (key: string) => supervisors!.cancel(key),
    cancelJob: (input?: { job?: string | null }) => supervisors!.cancelJob(input),
    restartJob: (input?: { job?: string | null; text?: string }) => supervisors!.restartJob(input),
    checkRestart: restart.checkRestart,
    drainCommands: commands.drainCommands,
    checkStall: (job: JobRecord) => stallWatch.checkStall(job),
    checkLoopHealth: (job: JobRecord) => loopHealth.checkLoopHealth(job),
    scheduleJob: scheduleRuntime.scheduleJob,
    cancelScheduled: scheduleRuntime.cancelScheduled,
    startDueJobs: scheduleRuntime.startDueJobs,
    startDueDeliveries: () =>
      delivery.startDueDeliveries((job) => routeEvent(job.key, job.id, { type: "timer" })),
    startDueLoops: loopRunner.startDueLoops,
    notices,
    prompts,
    redeliver: delivery.redeliver,
    stats: () => ({ running: supervisors!.runningCount(), pending: jobs.queuedCount() }),
    pruneLogs: () => statePrune.pruneLogs(),
  };
}
