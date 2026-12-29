import type { JobInboundRecord, JobRecord, TurnInbound } from "../contracts/runtime.ts";
import type { RowAddress } from "../contracts/types.ts";
import type { WorkerRuntimePort, WorkerSessionRepository } from "../contracts/worker-runtime.ts";

export interface WorkerRuntimeDeps {
  sessions: WorkerSessionRepository;
  workerEnv: () => Record<string, string>;
}

export class WorkerRuntime implements WorkerRuntimePort {
  constructor(private readonly deps: WorkerRuntimeDeps) {}

  rowIdentityFor(job: JobRecord | null | undefined, key: string): RowAddress {
    return this.deps.sessions.addressFor(job, key);
  }

  recordHarnessSession(
    key: string,
    sessionId: string | null | undefined,
    jobId?: unknown,
  ): boolean {
    return this.deps.sessions.recordHarnessSession(key, sessionId, jobId);
  }

  workerEnv(
    key: unknown,
    chain: number,
    botId: string,
    inbound: TurnInbound | JobInboundRecord | null | undefined,
    identity: RowAddress = {},
  ): Record<string, string> {
    const inherited = this.deps.workerEnv();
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
}
