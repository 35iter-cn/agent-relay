import type { TurnWorkerDeps } from "./turn-run.ts";
import type { ConversationRecord, JobInboundRecord, JobRecord } from "../contracts/runtime.ts";
import { kindOf } from "../../domain/jobs/model.ts";
import { CONVERSATION_RELOAD_IDLE_MS } from "../shared/limits.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export function createTurnPrompt(
  input: TurnWorkerDeps,
  deps: { runtimeInbound: (job: JobRecord) => JobInboundRecord },
) {
  const {
    services,
    adapter,
    now,
    db,
    notices,
    prompts,
    workers,
    children,
    poolByKey,
    mapGet,
    mapDelete,
    appendLog,
    log,
    isScheduledLike,
    scheduledFields,
    scheduledBrief,
    sessionBound,
  } = input;
  const { runtimeInbound } = deps;

  function idleReloadDue(
    conversationId: number,
    job: JobRecord,
    entry: ConversationRecord,
  ): boolean {
    if (!sessionBound(entry)) return false;
    const endedAt = services.lastTurnEndedAt(db, conversationId, {
      excludeJobId: Number(String(job.id ?? "").replace(/^job-/, "")),
    });
    if (endedAt == null) return false;
    return now() - endedAt > CONVERSATION_RELOAD_IDLE_MS;
  }

  /** When due, first swap the session that should be swapped, then enter this round; when not due, just run. */
  function prepareTurn(job: JobRecord, entry: ConversationRecord): Promise<boolean> | null {
    if (!db) return null;
    // schedule / wake are rounds that "continue the previous session": they do not carry a cold start, and should not
    // lose memory because of one reload (after #135 scheduled has no cold prompt). The mark stays on the session, landing on the next ordinary message.
    if (isScheduledLike(job) || kindOf(job) === "loop") return null;
    const conversationId = services.conversationIdForKey(db, job.key);
    if (conversationId == null) return null;
    // the set ones (identity swap / `conversation reload`) go first: that is a cold start the person explicitly asked for.
    if (services.conversationNeedsReset(db, conversationId))
      return resetConversationSession(job, entry, "reset");
    if (!idleReloadDue(conversationId, job, entry)) return null;
    return resetConversationSession(job, entry, "idle");
  }

  /**
   * Make the next round really swap the harness session: clear both handles (the one in the db and the in-memory projection), and close
   * the still-live worker — otherwise acquireWorker would reuse it directly and the old context would stay inside.
   * Four things set this: swapping the identity, editing the identity's body, `conversation reload`, idle too long; they all come here the same way.
   * The close happens at the round's start, without interrupting the round that is answering. The session's identity (`soul_id`) does not move.
   */
  async function resetConversationSession(
    job: JobRecord,
    entry: ConversationRecord,
    reason: string = "reset",
  ): Promise<boolean> {
    const conversationId = db ? services.conversationIdForKey(db, job.key) : null;
    if (conversationId == null) return false;
    // the dropped handle must be taken before it is cleared: the reloaded round's first prompt must say who it was.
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
    // A pooled harness indexes the live session by key too; a stale entry would hand the
    // old session straight back to acquirePooledSession.
    mapDelete(poolByKey, job.key, job);

    if (entry) {
      entry.harnessSessionId = null;
      entry.harnessSessionFile = null;
      // this round's first prompt uses these two fields to know "it is a cold start, and who the previous session was".
      entry.resetReason = reason;
      entry.resetSession = dropped;
    }
    services.setAgentSession(db, conversationId, null);
    services.clearResetPending(db, conversationId);
    appendLog({
      event: "session-reset",
      key: job.key,
      conversation: conversationId,
      reason,
      session: dropped,
    });
    return true;
  }

  /** The cold-start note belongs only to that round's first prompt: taking it consumes it, a retry will not get it again. */
  function takeReload(entry: ConversationRecord): { reason: string; previous: unknown } | null {
    const reason = String(entry?.resetReason ?? "");
    if (!reason) return null;
    const reload = { reason, previous: entry.resetSession ?? null };
    delete entry.resetReason;
    delete entry.resetSession;
    return reload;
  }

  function buildPrompt(
    job: JobRecord,
    entry: ConversationRecord,
    full: boolean,
  ): string | Promise<string> {
    const inbound = runtimeInbound(job);
    const conversationId = db ? services.conversationIdForKey(db, job.key) : null;
    const extra = { conversation_id: conversationId == null ? "" : String(conversationId) };
    // the identity enters the prompt only on the session's first round: binding already forced a session swap, and later rounds still have it in context.
    const soul =
      full && db && conversationId != null
        ? services.soulForConversation(db, conversationId)
        : null;
    // the cold-start's cause lives only for this round: once said it is gone, not stored in a db column.
    const reload = takeReload(entry);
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
  }

  return { prepareTurn, buildPrompt, idleReloadDue, resetConversationSession, takeReload };
}
