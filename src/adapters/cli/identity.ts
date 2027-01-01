import type { CommandDeps } from "./types.ts";

export const HARNESS_SESSION_ENV_KEYS = [
  "PI_SESSION_ID",
  "CODEX_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "GROK_SESSION_ID",
  "OPENCODE_SESSION_ID",
] as const;

export interface TurnIdentity {
  conversationId: number | null;
  loopRoundId: number | null;
  channel: string;
  thread: string;
  botId: string;
  source: string | null;
  ambiguous: boolean;
}

function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function emptyIdentity(source: string | null = null, ambiguous = false): TurnIdentity {
  return {
    conversationId: null,
    loopRoundId: null,
    channel: "",
    thread: "",
    botId: "",
    source,
    ambiguous,
  };
}

export function resolveTurnIdentity(deps: CommandDeps = {}): TurnIdentity {
  const env = deps.env ?? process.env;
  const lookup = deps.identity;
  const targets = new Map<
    string,
    {
      conversationId: number | null;
      loopRoundId: number | null;
      channel: string;
      thread: string;
      botId: string;
    }
  >();
  const sources: string[] = [];
  let ambiguous = false;
  for (const key of HARNESS_SESSION_ENV_KEYS) {
    const sessionId = String(env[key] ?? "").trim();
    if (!sessionId || !lookup) continue;
    const resolved = lookup.forHarnessSession(sessionId);
    if (!resolved) continue;
    sources.push(key);
    if (resolved.ambiguous) {
      ambiguous = true;
      continue;
    }
    const conversationId = positive(resolved.conversationId);
    const loopRoundId = positive(resolved.loopRoundId);
    const channel = String(resolved.channel ?? "").trim();
    const thread = String(resolved.thread ?? "").trim();
    const botId = String(resolved.botId ?? "").trim();
    if (conversationId == null && loopRoundId == null && !channel && !thread && !botId) continue;
    const target =
      conversationId == null && loopRoundId == null
        ? `meta|${channel}|${thread}|${botId}`
        : `${conversationId ?? "-"}|${loopRoundId ?? "-"}`;
    if (!targets.has(target)) {
      targets.set(target, {
        conversationId,
        loopRoundId,
        channel,
        thread,
        botId,
      });
    }
  }
  const source = sources.length ? sources.join(",") : null;
  if (ambiguous || targets.size > 1) return emptyIdentity(source, true);
  if (targets.size === 0) return emptyIdentity(source, false);
  return { ...targets.values().next().value!, source, ambiguous: false };
}
