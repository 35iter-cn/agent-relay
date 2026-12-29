import type { WorkerSessionRepository } from "../../application/contracts/worker-runtime.ts";
import type { ConversationStore, JobRecord } from "../../application/contracts/runtime.ts";
import type { RowAddress } from "../../application/contracts/types.ts";
import type { SqliteDb } from "../../storage.ts";
import { conversationIdForKey, parseRoundKey, roundFor } from "./queries.ts";
import { rememberConversation } from "./write-threads.ts";
import { setJobAgentSession } from "./write-jobs.ts";

export function createWorkerSessionRepository(
  db: SqliteDb,
  convs: ConversationStore,
): WorkerSessionRepository {
  return {
    addressFor(job: JobRecord | null | undefined, key: string): RowAddress {
      if (job?.targetRoundId != null) return { loopRoundId: Number(job.targetRoundId) };
      if (job?.loop) {
        const round = roundFor(db, job.loop.id, job.loop.round);
        if (round?.id != null) return { loopRoundId: Number(round.id) };
      }
      let conversationId = conversationIdForKey(db, key ?? job?.key);
      if (!conversationId && job) {
        conversationId =
          rememberConversation(db, job, { origin: job.noticeId ? "notice" : "user" })
            ?.conversationId ?? null;
      }
      return conversationId != null ? { conversationId: Number(conversationId) } : {};
    },

    recordHarnessSession(
      key: string,
      sessionId: string | null | undefined,
      jobId?: unknown,
    ): boolean {
      if (!sessionId) return false;
      const reported = String(sessionId);
      let targetJobId = Number(String(jobId ?? "").replace(/^job-/, ""));
      if (!Number.isFinite(targetJobId)) {
        const conversationId = conversationIdForKey(db, key);
        const active =
          conversationId != null
            ? db
                .query(
                  `SELECT id FROM jobs WHERE conversation_id = ? AND status IN ('running','retrying','answered') ORDER BY id DESC LIMIT 1`,
                )
                .get(Number(conversationId))
            : null;
        if (active?.id != null) targetJobId = Number(active.id);
        else {
          const parsed = parseRoundKey(key);
          const round = parsed ? roundFor(db, parsed.loopId, parsed.round) : null;
          if (round?.job_id != null) targetJobId = Number(round.job_id);
        }
      }
      const held = db
        .query("SELECT agent_session_id FROM jobs WHERE id = ?")
        .get(targetJobId)?.agent_session_id;
      const changed = (held == null ? null : String(held)) !== reported;
      if (changed) {
        setJobAgentSession(db, targetJobId, reported);
        // A job accepted before its conversation existed carries no link yet: bind it now so the derivation sees this row.
        const conversationId = conversationIdForKey(db, key);
        if (conversationId != null)
          db.query(
            "UPDATE jobs SET conversation_id = COALESCE(conversation_id, ?) WHERE id = ?",
          ).run(Number(conversationId), targetJobId);
      }
      const entry = convs.get(key) ?? convs.ensure(key, { session: key });
      if (entry && entry.agentSessionId !== reported) {
        entry.agentSessionId = reported;
        convs.save(entry);
      }
      return changed;
    },
  };
}
