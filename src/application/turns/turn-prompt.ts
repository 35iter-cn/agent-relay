import type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type { ConversationRecord, JobInboundRecord, JobRecord } from "../contracts/runtime.ts";
import { kindOf } from "../../domain/jobs/model.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export class TurnPrompt {
  constructor(
    private readonly input: TurnWorkerDeps,
    private readonly deps: { runtimeInbound: (job: JobRecord) => JobInboundRecord },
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
    const { conversations, mapGet, workers, mapDelete, children, log, convs, appendLog } =
      this.input;
    const conversationId = conversations.conversationIdForKey(job.key);
    if (conversationId == null) return false;
    const dropped = entry?.harnessSessionId ?? entry?.harnessSessionFile ?? null;
    const worker = mapGet(workers, job.key, job);
    if (worker && !worker.exited()) {
      try {
        await worker.close();
      } catch (error) {
        log("warn", "session-reset-close", errorMessage(error));
      }
    }
    mapDelete(workers, job.key, job);
    mapDelete(children, job.key, job);
    if (entry) {
      entry.harnessSessionId = null;
      entry.harnessSessionFile = null;
      entry.resetReason = reason;
      entry.resetSession = dropped;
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
    delete entry.resetReason;
    delete entry.resetSession;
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
    if (kindOf(job) === "loop" && job.loop) {
      if (job.loop.resume && !full) return prompts.turnMessage({ adapter, inbound });
      return prompts.loopRound({ ...base, loop: job.loop });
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

export function createTurnPrompt(
  input: TurnWorkerDeps,
  deps: { runtimeInbound: (job: JobRecord) => JobInboundRecord },
): TurnPrompt {
  return new TurnPrompt(input, deps);
}
