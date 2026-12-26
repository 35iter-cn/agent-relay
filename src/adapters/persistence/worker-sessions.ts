import type { WorkerSessionRepository } from "../../application/contracts/worker-runtime.ts";
import type { ConversationStore, JobRecord } from "../../application/contracts/runtime.ts";
import type { RowAddress } from "../../application/contracts/services.ts";
import type { SqliteDb } from "../../storage.ts";
import {
  agentSessionIdForConversation,
  conversationIdForKey,
  parseRoundKey,
  roundFor,
} from "./queries.ts";
import { rememberConversation, setAgentSession } from "./write-threads.ts";
import { setRoundAgentSession } from "./write-loops.ts";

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

    recordHarnessSession(key: string, sessionId: string | null | undefined): boolean {
      if (!sessionId) return false;
      const entry = convs.get(key) ?? convs.ensure(key, { session: key });
      if (entry) {
        const changed = entry.harnessSessionId !== sessionId;
        if (changed) {
          entry.harnessSessionId = sessionId;
          convs.save(entry);
        }
        return changed;
      }
      const conversationId = conversationIdForKey(db, key);
      if (conversationId) {
        const currentSession = agentSessionIdForConversation(db, conversationId);
        const changed = currentSession !== sessionId;
        if (changed) setAgentSession(db, conversationId, sessionId);
        return changed;
      }
      const parsed = parseRoundKey(key);
      const round = parsed ? roundFor(db, parsed.loopId, parsed.round) : null;
      if (round) {
        const changed = round.agent_session_id !== sessionId;
        if (changed) setRoundAgentSession(db, round.id, sessionId);
        return changed;
      }
      return false;
    },
  };
}
