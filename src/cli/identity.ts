import type { SqliteDb } from "../infra/sqlite/types.ts";
import { ConversationCatalog } from "../relay/application/usecases/conversations/catalog.ts";
import { ConversationStore } from "../relay/adapters/persistence/sqlite/conversation-store.ts";

export const HARNESS_SESSION_ENV_KEYS = [
  "PI_SESSION_ID",
  "CODEX_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "GROK_SESSION_ID",
  "OPENCODE_SESSION_ID",
] as const;

export interface CliIdentity {
  conversationId: number | null;
  loopRoundId: number | null;
  loopId: string | null;
  round: number | null;
  channel: string;
  thread: string;
  botId: string;
  source: string | null;
  ambiguous: boolean;
}

export function resolveCliIdentity(
  db: SqliteDb | null,
  env: NodeJS.ProcessEnv = process.env,
): CliIdentity {
  const empty: CliIdentity = {
    conversationId: null,
    loopRoundId: null,
    loopId: null,
    round: null,
    channel: "",
    thread: "",
    botId: "",
    source: null,
    ambiguous: false,
  };
  if (!db) return empty;
  const catalog = new ConversationCatalog(new ConversationStore(db));
  const resolved: CliIdentity[] = [];
  const sources: string[] = [];
  for (const key of HARNESS_SESSION_ENV_KEYS) {
    const sessionId = String(env[key] ?? "").trim();
    if (!sessionId) continue;
    const hit = catalog.locateHarnessSession(sessionId);
    if (!hit) continue;
    sources.push(key);
    if (hit.ambiguous) return { ...empty, source: sources.join(","), ambiguous: true };
    const candidate: CliIdentity = {
      conversationId: hit.conversationId,
      loopRoundId: hit.loopRoundId,
      loopId: hit.loopId,
      round: hit.round,
      channel: hit.channel,
      thread: hit.thread,
      botId: hit.botId,
      source: key,
      ambiguous: false,
    };
    const signature = `${candidate.conversationId ?? "-"}|${candidate.loopRoundId ?? "-"}|${candidate.channel}|${candidate.thread}|${candidate.botId}`;
    if (
      !resolved.some(
        (item) =>
          `${item.conversationId ?? "-"}|${item.loopRoundId ?? "-"}|${item.channel}|${item.thread}|${item.botId}` ===
          signature,
      )
    ) {
      resolved.push(candidate);
    }
  }
  if (resolved.length > 1) return { ...empty, source: sources.join(","), ambiguous: true };
  if (!resolved.length) return empty;
  return { ...resolved[0], source: sources.join(",") };
}
