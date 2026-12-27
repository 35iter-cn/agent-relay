import type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type { ConversationRecord } from "../../domain/threads/types.ts";
import { Thread } from "../../domain/threads/entity.ts";
import type { JobInboundRecord, JobRecord, RuntimeState } from "../contracts/runtime.ts";
import { kindOf } from "../../domain/jobs/model.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export class TurnPrompt {
  constructor(
    private readonly input: TurnWorkerDeps,
    private readonly deps: {
    runtimeInbound: (job: JobRecord) => JobInboundRecord;
    runtime: RuntimeState;
  },
      runtimeInbound: (job: JobRecord) => JobInboundRecord;
      runtime: RuntimeState;
    },
  ) {}

  idleReloadDue = (conversationId: number, job: JobRecord, entry: ConversationRecord): boolean => {
    const { sessionBound, conversations, now } = this.input;
    if (!sessionBound(entry)) return false;
    const endedAt = conversations.lastTurnEndedAt(conversationId, {
      excludeJobId: Number(String(job.id ?? "").replace(/^job-/, "")),
    });
    if (endedAt == null) return false;
    return now() - endedAt > this.input.reloadIdleMs;
  };

  prepareTurn = (job: JobRecord, entry: ConversationRecord): Promise<boolean> | null => {
    const { isScheduledLike, conversations } = this.input;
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
    const { conversations, runtime, log, convs, appendLog } = this.input;
    const conversationId = conversations.conversationIdForKey(job.key);
    if (conversationId == null) return false;
    const dropped = entry?.harnessSessionId ?? entry?.harnessSessionFile ?? null;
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
    conversations.setAgentSession(conversationId, null);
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
    this.input.convs.save(entry);
    return reload;
  };

  buildPrompt = (
    job: JobRecord,
    entry: ConversationRecord,
    full: boolean,
  ): string | Promise<string> => {
    const {
      conversations,
      souls,
      adapter,
      notices,
      prompts,
      isScheduledLike,
      scheduledFields,
      scheduledBrief,
    } = this.input;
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
    return prompts.conversation(base);
  };
}
