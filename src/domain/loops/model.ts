import type { Loop, LoopMap } from "./types.ts";
import { cronNext, parseCron } from "./cron.ts";
import { utf8Bytes } from "../shared/bytes.ts";

const DEFAULT_PLATFORM = "slack";

export const MAX_LOOPS = 20;
export const MAX_TITLE_BYTES = 80;

export const BOT_ID_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;

const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export function isLoopId(id: unknown, platform: string = DEFAULT_PLATFORM): boolean {
  const value = String(id ?? "");
  const idPattern = new RegExp(`^loop-${platform}-(\\d+)$`);
  const slugPattern = new RegExp(`^([a-z][a-z0-9-]{0,31})-${platform}$`);
  return idPattern.test(value) || slugPattern.test(value);
}

export function validateSlug(slug: unknown): string | null {
  const value = String(slug ?? "").trim();
  if (!SLUG_PATTERN.test(value) || value.endsWith("-") || value === "loop") return "bad-slug";
  return null;
}

export function loopIdForSlug(slug: unknown, platform: string = DEFAULT_PLATFORM): string {
  const value = String(slug ?? "").trim();
  if (!value || validateSlug(value)) return "";
  return `${value}-${platform}`;
}

export function nextLoopId(
  loops: LoopMap | null | undefined,
  platform: string = DEFAULT_PLATFORM,
): string {
  const prefix = `loop-${platform}-`;
  let max = 0;
  for (const id of Object.keys(loops ?? {})) {
    if (!id.startsWith(prefix)) continue;
    const seq = Number(id.slice(prefix.length));
    if (Number.isFinite(seq) && seq > max) max = seq;
  }
  return `${prefix}${max + 1}`;
}

export function activeLoopCount(loops: LoopMap | null | undefined): number {
  return Object.values(loops ?? {}).filter((loop) => loop.state !== "deleted").length;
}

export function validateSchedule({ cron, nowMs }: { cron?: unknown; nowMs?: number } = {}) {
  if (String(cron ?? "").trim() === "") return "cron-required";
  const parsed = parseCron(cron);
  if (!parsed) return "bad-cron";
  if (nowMs == null) return null;
  return Number.isFinite(cronNext(parsed, nowMs)) ? null : "never-fires";
}

export function normalizeLoopTitle(title: unknown): string | null {
  const value = String(title ?? "").trim();
  return value || null;
}

export function validateLoopTitle(title: unknown): string | null {
  const value = normalizeLoopTitle(title);
  if (!value) return null;
  return utf8Bytes(value) > MAX_TITLE_BYTES ? "title-too-long" : null;
}

export function loopBotId(loop: { botId?: unknown } | null | undefined): string {
  const id = String(loop?.botId ?? "pi").trim();
  return id || "pi";
}

/** The shape a bot id has to have before anyone asks whether that bot exists. */
export function validateBotId(botId: unknown): string | null {
  const value = String(botId ?? "").trim();
  if (!value) return "bot-required";
  return BOT_ID_PATTERN.test(value) ? null : "bad-bot";
}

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
}): Loop & { lastMessageId: string | null; createdBy: unknown } {
  return {
    id,
    title: normalizeLoopTitle(title),
    prompt: "",
    promptFile: promptFile ?? `${String(configDir ?? "")}/prompts/loops/${id}/prompt.md`,
    promptInline: false,
    cron: cron as string,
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
