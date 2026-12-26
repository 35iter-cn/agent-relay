import type { WorkersDeps } from "../contracts/workers-deps.ts";
import type { JobInboundRecord, JobRecord, TurnInbound } from "../contracts/runtime.ts";
import type { RowAddress } from "../contracts/services.ts";

export function createWorkerRuntime(input: WorkersDeps) {
  const { services, config, db, convs } = input;

  function rowIdentityFor(job: JobRecord | null | undefined, key: string): RowAddress {
    if (!db) return {};
    if (job?.targetRoundId != null) return { loopRoundId: Number(job.targetRoundId) };
    if (job?.loop) {
      const round = services.roundFor(db, job.loop.id, job.loop.round);
      if (round?.id != null) return { loopRoundId: Number(round.id) };
    }
    let conversationId = services.conversationIdForKey(db, key ?? job?.key);
    if (!conversationId && job) {
      conversationId =
        services.rememberConversation(db, job, { origin: job.noticeId ? "notice" : "user" })
          ?.conversationId ?? null;
    }
    return conversationId != null ? { conversationId: Number(conversationId) } : {};
  }

  /**
   * The session handle the harness reports back: the row is the source of truth.
   * With a db it lands on conversations.agent_session_id or loop_rounds.agent_session_id;
   * changing only memory would be lost on a restart.
   * Returns whether the handle changed (decides whether to log acp-session / pi-session).
   */
  function recordHarnessSession(key: string, sessionId: string | null | undefined): boolean {
    if (!sessionId) return false;
    const entry = convs.get(key) ?? convs.ensure(key, { session: key });
    if (entry) {
      const changed = entry.harnessSessionId !== sessionId;
      if (changed) entry.harnessSessionId = sessionId;
      return changed;
    }
    const conversationId = services.conversationIdForKey(db, key);
    if (conversationId) {
      const currentSession = services.agentSessionIdForConversation(db, conversationId);
      const changed = currentSession !== sessionId;
      if (changed) services.setAgentSession(db, conversationId, sessionId);
      return changed;
    }
    const parsed = services.parseRoundKey(key);
    const round = parsed ? services.roundFor(db, parsed.loopId, parsed.round) : null;
    if (round) {
      const changed = round.agent_session_id !== sessionId;
      if (changed) services.setRoundAgentSession(db, round.id, sessionId);
      return changed;
    }
    return false;
  }

  function workerEnv(
    key: unknown,
    chain: number,
    botId: string,
    inbound: TurnInbound | JobInboundRecord | null | undefined,
    identity: RowAddress = {},
  ): Record<string, string> {
    const inherited = services.workerEnvWithShim(config.configDir);
    const env: Record<string, string> = {
      ...inherited,
      AGENT_RELAY_SELF_CHAIN: String(chain ?? 0),
      AGENT_RELAY_BOT: botId,
      ...(inbound?.channel ? { AGENT_RELAY_CHANNEL: String(inbound.channel) } : {}),
      ...(inbound?.replyTo ? { AGENT_RELAY_THREAD: String(inbound.replyTo) } : {}),
    };
    delete env.AGENT_RELAY_KEY;
    delete env.AGENT_RELAY_CONVERSATION_ID;
    delete env.AGENT_RELAY_LOOP_ROUND_ID;
    if (identity.loopRoundId != null) env.AGENT_RELAY_LOOP_ROUND_ID = String(identity.loopRoundId);
    else if (identity.conversationId != null)
      env.AGENT_RELAY_CONVERSATION_ID = String(identity.conversationId);
    return env;
  }

  return { rowIdentityFor, recordHarnessSession, workerEnv };
}
