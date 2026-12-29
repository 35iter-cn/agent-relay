import { parseAt } from "../../domain/shared/time.ts";
import type { NoticePort } from "../contracts/notice.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { Loop } from "../../domain/loops/entity.ts";
import type { LoopHistoryPort, PromptRepositoryPort } from "../contracts/persistence.ts";
import type { LoopService } from "../services/loops.ts";
import { parseRoundKey } from "../shared/round-key.ts";
import type {
  ConversationStore,
  JobRecord,
  JobStore,
  LoopStore,
  RoundLoop,
} from "../contracts/runtime.ts";
import { log } from "../shared/log.ts";
import type { RelayConfig } from "../contracts/config.ts";

export interface LoopTrackerRuntimePort {
  loopFor(job: JobRecord): RoundLoop | null;
  clearLoop(job: JobRecord): void;
}
import { kindOf } from "../../domain/jobs/model.ts";
import { loopBotId } from "../../domain/loops/model.ts";
import { roundKeyFor, truncateOutput } from "../../domain/loops/round.ts";
import { localStamp } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { messageText } from "../../domain/replies.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export interface LoopTrackerDepsClock {
  now: () => number;
  isoNow: () => string;
}

export interface LoopTrackerDepsStores {
  jobs: JobStore;
  convs: ConversationStore;
  history: LoopHistoryPort;
  loopService: LoopService;
  loops: LoopStore;
  runtime: LoopTrackerRuntimePort;
}

export interface LoopTrackerDepsPlatform {
  appendLog: (record: Record<string, unknown>) => void;
  config: RelayConfig;
  loopHistoryDir: string;
  notices: NoticePort;
  prompts: PromptRepositoryPort;
}

export interface LoopTrackerDeps {
  clock: LoopTrackerDepsClock;
  stores: LoopTrackerDepsStores;
  platform: LoopTrackerDepsPlatform;
}

export class LoopRoundTracker {
  constructor(private readonly deps: LoopTrackerDeps) {}

  loopLastLine = (loop: {
    lastRunAt?: string | null;
    lastOutcome?: string | null;
    lastRunId?: string | null;
  }): string => {
    const at = parseAt(loop.lastRunAt);
    if (at == null) return "This is the first round.";
    return `${localStamp(at)} ${loop.lastOutcome ?? "-"} (${loop.lastRunId ?? "-"})`;
  };

  loopOfRound = (job: JobRecord): RoundLoop | null => {
    const { loops } = this.deps.stores;
    const { prompts, config } = this.deps.platform;
    const blob = this.deps.stores.runtime.loopFor(job);
    if (blob) return blob;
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
      last: this.loopLastLine(loop),
      trigger: "resume",
      lateMs: 0,
      botId: job.inbound?.botId ?? loopBotId(loop),
    };
  };

  roundTargetOf = (job: JobRecord): RoundLoop | null => {
    if (kindOf(job) === "loop") return job.loop ?? this.loopOfRound(job);
    if (job.targetRoundId != null) return this.loopOfRound(job);
    return null;
  };

  finishRound = async (job: JobRecord): Promise<void> => {
    const { loops, loopService, convs, jobs, history } = this.deps.stores;
    const { now, isoNow } = this.deps.clock;
    const { notices, loopHistoryDir } = this.deps.platform;
    const jobLoop = job.loop ?? this.deps.stores.runtime.loopFor(job);
    if (!jobLoop) return;
    const loop = loops.get(jobLoop.id);
    const runId = roundKeyFor(jobLoop.id, jobLoop.round ?? 0);
    const conversation = convs.get(job.key);
    const messageId = conversation?.messageId ?? job.parts?.[0]?.messageId ?? null;
    const roundOk = job.loopRoundStatus !== "failed";
    const noop = Boolean(job.noop);
    const delivered = job.status === "done" && !noop;
    const outcome = noop && roundOk ? "noop" : roundOk && delivered && messageId ? "ok" : "failed";
    if (outcome === "failed" && !job.error) {
      new Job(job).noteError(
        roundOk
          ? delivered
            ? "no-message-id"
            : "reply-failed"
          : (job.loopRoundStatus ?? "failed"),
      );
      jobs.save(job);
    }
    if (loop) {
      const roundBot = jobLoop.botId ?? loopBotId(loop);
      new Loop(loop).recordOutcome({
        outcome,
        messageId,
        countStreak: loopBotId(loop) === roundBot,
      });
      if (loopBotId(loop) === roundBot) {
        if (loop.failStreak >= 3 && loop.state === "armed") {
          loopService.setState(loop, "paused");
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
      roundId: conversation?.loopRoundId ?? null,
      agentSessionId: conversation?.harnessSessionId ?? null,
      sessionFile: conversation?.harnessSessionFile ?? null,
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
    this.deps.stores.runtime.clearLoop(job);
  };
}
