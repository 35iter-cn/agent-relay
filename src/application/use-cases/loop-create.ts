import { canonicalPromptPath } from "../../infra/fs/prompt-files.ts";
import { loopBotId, normalizeLoopTitle } from "../../domain/loops/model.ts";

export function createLoop({ id, configDir, cron = null, title = null, botId = "pi", createdBy = null, nowIso }: { id: string; configDir?: unknown; cron?: unknown; title?: unknown; botId?: string; createdBy?: unknown; nowIso: string }) {
  return {
    id,
    title: normalizeLoopTitle(title),
    prompt: "",
    promptFile: canonicalPromptPath(configDir, id),
    promptInline: false,
    cron,
    botId: loopBotId({ botId }),
    state: "armed",
    createdAt: nowIso,
    createdBy,
    lastRunAt: null,
    lastRunId: null,
    lastRound: 0,
    lastMessageId: null,
    lastOutcome: null,
    lastSkipAt: null,
    failStreak: 0,
  };
}
