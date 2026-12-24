import type { NoticeService } from "./notice-emit.ts";
import type { ApplicationServices } from "../contracts/services.ts";
import type { AppendLog, BoolCallback, ConversationStore, IsoNow, JobStore, KeyBusy, JobCallback, JobDelivery, JobVoidCallback, LatestJobLookup, LoopStore, MapOps, MetaStore, NoticeRepositoryPort, Now, PoolRegistry, RunningSet, RuntimeMap, SeenStore, WorkerRegistry, LooseRecord, RuntimeCallback , AcceptJobFn, CommandAction, DropReceiptsFn, GuardBacklogFn, InterruptFn, ProbeFn, PruneSeenFn, RoundStartedAtFn,} from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { isFinished, kindOf } from "../../domain/jobs/model.ts";
import { messageText } from "../../domain/replies.ts";
import { loopBotId } from "../../domain/loops/model.ts";
import { LOOP_ROUNDS_PER_HOUR, loopLateMs, roundSkipReason, roundsInLastHour } from "../../domain/loops/schedule.ts";
import { roundKeyFor, roundTitle, truncateOutput } from "../../domain/loops/round.ts";
import { isoAt, localStamp } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";

export interface LoopRunnerDeps {
  acceptJob: AcceptJobFn;
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  config: RelayConfig;
  convs: ConversationStore;
  db: unknown;
  drainInbox: () => void;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  loopHistoryDir: string;
  loops: LoopStore;
  meta: MetaStore;
  notices: NoticeService;
  now: () => number;
  running: RunningSet;
  services: ApplicationServices;
}

export function createLoopRunner(deps: LoopRunnerDeps) {
  const { acceptJob, drainInbox } = deps;
  const { services, db, adapter, notices, log, appendLog, isoNow, now, config, running, loopHistoryDir, jobs, convs, loops, meta } = deps;

  function loopLastLine(loop: any) {
    const at = Date.parse(loop.lastRunAt ?? "");
    if (!Number.isFinite(at)) return "This is the first round.";
    return `${localStamp(at)} ${loop.lastOutcome ?? "-"} (${loop.lastRunId ?? "-"})`;
  }

  function loopOfRound(job: any) {
    if (job?.loop?.id) return job.loop;
    const parsed = services.parseRoundKey(job?.key);
    const loop = parsed ? loops.get(parsed.loopId) : null;
    if (!parsed || !loop) return null;
    return {
      id: loop.id,
      title: loop.title ?? null,
      round: parsed.round,
      prompt: services.resolveLoopPrompt(services.canonicalPromptPath(config.configDir, loop.id)).text ?? "",
      promptFile: services.canonicalPromptPath(config.configDir, loop.id),
      dir: services.loopDir(config.configDir, loop.id),
      last: loopLastLine(loop),
      trigger: "resume",
      lateMs: 0,
      botId: job.inbound?.botId ?? loopBotId(loop),
    };
  }

  function roundTargetOf(job: any) {
    if (kindOf(job) === "loop") return job.loop ?? loopOfRound(job);
    if (job.targetRoundId != null) return loopOfRound(job);
    return null;
  }

  function openRoundJob(loop: any) {
    if (!loop?.lastRunId) return null;
    const job = jobs.findByDedupe(loop.lastRunId);
    return job && !isFinished(job) ? job : null;
  }

  function roundJobIdsOf(loopId: any) {
    const pattern = new RegExp(`^${String(loopId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-r\\d+$`);
    return jobs.list().filter((job: any) => pattern.test(String(job.key ?? ""))).map((job: any) => job.id);
  }

  function loopBusy(loopId: any) {
    return jobs.list().filter((job: any) => String(job.key ?? "").startsWith(`${loopId}-r`) && /^\d+$/.test(String(job.key ?? "").slice(String(loopId).length + 2))).some((job: any) => !isFinished(job));
  }

  function purgeLoopEverywhere(loopId: any) {
    const jobIds = roundJobIdsOf(loopId);
    loops.purge(loopId, jobIds);
    for (const id of jobIds) jobs.delete(id);
    try {
      services.removeLoopHistory(loopHistoryDir, loopId);
    } catch (error: any) {}
    appendLog({ event: "loop-deleted", loop: loopId, jobs: jobIds.length });
  }

  async function runLoopRound(loop: any, { trigger = "tick" }: any = {}) {
    const at = now();
    const round = Number(loop.lastRound ?? 0) + 1;
    const runId = roundKeyFor(loop.id, round);
    const header = roundTitle(loop, round);
    const lateMs = loopLateMs(loop, at);
    const promptFile = services.canonicalPromptPath(config.configDir, loop.id);
    const source = services.resolveLoopPrompt(promptFile);
    const ownerBot = loopBotId(loop);
    services.ensureLoop(db, loop, at);
    const job = acceptJob({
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
    }, {}, { kind: "loop", chain: 0, dueAt: isoAt(at - lateMs), lateMs });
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
      dir: services.loopDir(config.configDir, loop.id),
      last: loopLastLine(loop),
      trigger,
      lateMs,
      botId: ownerBot,
    };
    services.rememberRound(db, { loopId: loop.id, round, jobId: job.id, startedAt: at });
    services.touchLoop(db, { loopId: loop.id, round, runId, at });
    meta.addRoundStamp(at);
    loop.lastRound = round;
    loop.lastRunId = runId;
    loop.lastRunAt = isoAt(at);
    loop.lastOutcome = null;
    appendLog({ event: "loop-round", loop: loop.id, runId, job: job.id, trigger, lateMs });
    if (source.error) {
      job.status = "failed";
      job.error = source.error;
      job.loopRoundStatus = "failed";
      job.updatedAt = isoNow();
      appendLog({ event: "prompt-source", loop: loop.id, runId, error: source.error, path: promptFile });
      await finishRound(job);
      return job;
    }
    drainInbox();
    return job;
  }

  function throttleNotice(loopId: any = "") {
    const at = Date.parse(meta.get("loop_throttle_at") ?? "");
    if (Number.isFinite(at) && now() - at < 3_600_000) return;
    const noticedAt = now();
    meta.set("loop_throttle_at", isoAt(noticedAt));
    notices
      .emit({ head: messageText("N2002", noticedAt), text: String(loopId ?? ""), group: SYSTEM_GROUP, at: noticedAt })
      .catch((error: any) => log("warn", "loop-throttle-notice", String(error?.message ?? error)));
  }

  async function startDueLoops() {
    const at = now();
    let started = 0;
    for (const loop of loops.list()) {
      const reason = roundSkipReason({
        loop: loop as any,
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
        appendLog({ event: "loop-skip", loop: loop.id, at: isoAt(at) });
        continue;
      }
      if (reason) continue;
      await runLoopRound(loop, { trigger: "tick" });
      started += 1;
    }
    return started;
  }

  async function finishRound(job: any) {
    const loop = loops.get(job.loop?.id);
    const runId = roundKeyFor(job.loop.id, job.loop.round);
    const messageId = convs.get(job.key)?.messageId ?? job.parts?.[0]?.messageId ?? null;
    const roundOk = job.loopRoundStatus !== "failed";
    const noop = Boolean(job.noop);
    const delivered = job.status === "done" && !noop;
    const outcome = noop && roundOk ? "noop" : roundOk && delivered && messageId ? "ok" : "failed";
    if (outcome === "failed" && !job.error) job.error = roundOk ? (delivered ? "no-message-id" : "reply-failed") : job.loopRoundStatus ?? "failed";
    if (loop) {
      loop.lastMessageId = messageId;
      loop.lastOutcome = outcome;
      // A round accepted before a `loop update --bot` belongs to the bot that ran it: its
      // failure must not land on the streak, or trip the pause, of the bot that replaced it.
      const roundBot = job.loop.botId ?? loopBotId(loop);
      if (loopBotId(loop) === roundBot) {
        loop.failStreak = outcome === "failed" ? Number(loop.failStreak ?? 0) + 1 : 0;
        if (loop.failStreak >= 3 && loop.state === "armed") {
          loop.state = "paused";
          const at = now();
          notices
            .emit({ head: messageText("N2001", at), text: loop.id, group: SYSTEM_GROUP, at })
            .catch((error: any) => log("warn", "loop-pause-notice", String(error?.message ?? error)));
        }
      }
    }
    services.appendRound(loopHistoryDir, job.loop.id, {
      runId,
      loopId: job.loop.id,
      round: job.loop.round,
      at: isoNow(),
      trigger: job.loop.trigger,
      jobId: job.id,
      key: job.key,
      bot: job.loop.botId ?? null,
      messageId,
      outcome,
      error: job.error ?? null,
      lateMs: job.loop.lateMs ?? 0,
      output: truncateOutput(job.loopOutput ?? ""),
    });
  }

  return {
    loopLastLine, loopOfRound, roundTargetOf, openRoundJob, roundJobIdsOf, loopBusy,
    purgeLoopEverywhere, runLoopRound, throttleNotice, startDueLoops, finishRound,
  };
}
