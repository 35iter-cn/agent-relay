import { loopBotId, normalizeLoopTitle } from "../../domain/loops/model.ts";
import type { LoopRecord } from "../contracts/runtime.ts";

export function createLoop({
  id,
  configDir,
  promptFile,
  cron = null,
  title = null,
  botId = "pi",
  createdBy = null,
  nowIso,
}: {
  id: string;
  configDir?: unknown;
  promptFile?: string;
  cron?: unknown;
  title?: unknown;
  botId?: string;
  createdBy?: unknown;
  nowIso: string;
}): LoopRecord {
  return {
    id,
    title: normalizeLoopTitle(title),
    prompt: "",
    promptFile: promptFile ?? `${String(configDir ?? "")}/prompts/loops/${id}/prompt.md`,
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
  } as LoopRecord;
}
