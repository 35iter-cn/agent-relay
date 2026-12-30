import type { CommandDeps } from "./types.ts";

export interface TurnIdentity {
  conversationId: number | null;
  loopRoundId: number | null;
  channel: string;
  thread: string;
  botId: string;
}

function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function resolveTurnIdentity(deps: CommandDeps = {}): TurnIdentity {
  const env = deps.env ?? process.env;
  let conversationId = positive(env.AGENT_RELAY_CONVERSATION_ID);
  let loopRoundId = positive(env.AGENT_RELAY_LOOP_ROUND_ID);
  let channel = String(env.AGENT_RELAY_CHANNEL ?? "").trim();
  let thread = String(env.AGENT_RELAY_THREAD ?? "").trim();
  let botId = String(env.AGENT_RELAY_BOT ?? "").trim();
  if (conversationId == null && loopRoundId == null) {
    const sessionId = String(env.PI_SESSION_ID ?? "").trim();
    const resolved = sessionId && deps.identity ? deps.identity.forHarnessSession(sessionId) : null;
    if (resolved) {
      conversationId = resolved.conversationId;
      loopRoundId = resolved.loopRoundId;
      channel = channel || resolved.channel || "";
      thread = thread || resolved.thread || "";
      botId = botId || resolved.botId || "";
    }
  }
  return { conversationId, loopRoundId, channel, thread, botId };
}
