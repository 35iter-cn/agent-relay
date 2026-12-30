import { log } from "../shared/log.ts";
import type { TurnWorkerDeps } from "./turn-deps.ts";
import type { ConversationRecord } from "../../domain/threads/types.ts";
import { Thread } from "../../domain/threads/entity.ts";
import type { JobInboundRecord, JobRecord } from "../contracts/runtime.ts";
import type { ActorState } from "./actor-state.ts";
import { kindOf } from "../../domain/jobs/model.ts";
import { formatSlackTs } from "../../domain/shared/time.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export class TurnPrompt {
  constructor(
    private readonly input: TurnWorkerDeps,
    private readonly deps: {
      runtimeInbound: (job: JobRecord) => JobInboundRecord;
      runtime: ActorState;
    },
  ) {}

  idleReloadDue = (conversationId: number, job: JobRecord, entry: ConversationRecord): boolean => {
    const { sessionBound } = this.input.rules;
    const { conversations } = this.input.stores;
    const { now } = this.input.clock;
    if (!sessionBound(entry)) return false;
    const endedAt = conversations.lastTurnEndedAt(conversationId, {
      excludeJobId: Number(String(job.id ?? "").replace(/^job-/, "")),
    });
    if (endedAt == null) return false;
    return now() - endedAt > this.input.clock.reloadIdleMs;
  };

  prepareTurn = (job: JobRecord, entry: ConversationRecord): Promise<boolean> | null => {
    const { isScheduledLike } = this.input.rules;
    const { conversations } = this.input.stores;
    if (isScheduledLike(job) || kindOf(job) === "loop") return null;
    const conversationId = conversations.conversationIdForKey(job.key);
    if (conversationId == null) return null;
    if (conversations.conversationNeedsReset(conversationId))
      return this.resetConversationSession(job, entry, "reset");
    if (!this.idleReloadDue(conversationId, job, entry)) return null;
    return this.resetConversationSession(job, entry, "idle");
  };

  resetConversationSession = async (
    job: JobRecord,
    entry: ConversationRecord,
    reason: string = "reset",
  ): Promise<boolean> => {
    const { conversations, convs } = this.input.stores;
    const { runtime } = this.input.flow;
    const { appendLog } = this.input.platform;
    const conversationId = conversations.conversationIdForKey(job.key);
    if (conversationId == null) return false;
    const dropped = entry?.agentSessionId ?? entry?.harnessSessionFile ?? null;
    const worker = runtime.workerFor(job.key, job);
    if (worker && !worker.exited()) {
      try {
        await worker.close();
      } catch (error) {
        log("warn", "session-reset-close", errorMessage(error));
      }
    }
    runtime.dropWorker(job.key, job);
    runtime.dropChild(job.key, job);
    if (entry) {
      const thread = new Thread(entry);
      thread.setSession(null);
      thread.requestReset(reason, dropped);
      convs.save(entry);
    }
    // Every stored handle of the conversation goes cold at once — matching the old column-clear semantics:
    // the dropped sid was already captured above for this turn's reload note; derivation stays null until a report lands.
    conversations.blankAgentSessionsForConversation(conversationId);
    conversations.clearResetPending(conversationId);
    appendLog({
      event: "session-reset",
      key: job.key,
      conversation: conversationId,
      reason,
      session: dropped,
    });
    return true;
  };

  takeReload = (entry: ConversationRecord): { reason: string; previous: unknown } | null => {
    const reason = String(entry?.resetReason ?? "");
    if (!reason) return null;
    const reload = { reason, previous: entry.resetSession ?? null };
    new Thread(entry).clearReset();
    this.input.stores.convs.save(entry);
    return reload;
  };

  resumeInbound = (job: JobRecord, inbound: JobInboundRecord): JobInboundRecord =>
    job.auto === "stall-restart"
      ? { ...inbound, messageId: formatSlackTs(this.input.clock.now()) }
      : inbound;

  buildPrompt = (
    job: JobRecord,
    entry: ConversationRecord,
    full: boolean,
  ): string | Promise<string> => {
    const { conversations, souls } = this.input.stores;
    const { adapter, notices, prompts } = this.input.platform;
    const { isScheduledLike, scheduledFields, scheduledBrief } = this.input.rules;
    const inbound = this.deps.runtimeInbound(job);
    const conversationId = conversations.conversationIdForKey(job.key);
    const extra = { conversation_id: conversationId == null ? "" : String(conversationId) };
    const soul = full && conversationId != null ? souls.soulForConversation(conversationId) : null;
    const reload = this.takeReload(entry);
    const base = { adapter, inbound, extra, soul, reload };
    const blob = this.deps.runtime.loopFor(job.id) ?? job.loop;
    if (kindOf(job) === "loop" && blob) {
      if (blob.resume && !full) return prompts.turnMessage({ adapter, inbound });
      return prompts.loopRound({ ...base, loop: blob });
    }
    if (isScheduledLike(job))
      return prompts.scheduled({
        ...base,
        ...scheduledFields(job),
        brief: scheduledBrief(job),
        full,
      });
    if (job.noticeId) {
      const notice = notices.get(job.noticeId);
      if (notice) return prompts.noticeReply({ ...base, notice });
    }
    return prompts.conversation({ ...base, inbound: this.resumeInbound(job, inbound) });
  };
}
