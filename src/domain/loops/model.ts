import { join } from "node:path";
import { BOT_ID_PATTERN, PLATFORM } from "../../infra/config.ts";
import type { Loop, LoopMap } from "../../ports/loop.ts";
import { cronNext, parseCron } from "./cron.ts";
import { validatePromptFile } from "./prompt.ts";

export const MAX_LOOPS = 20;
export const MAX_TITLE_BYTES = 80;

const ID_PATTERN = new RegExp(`^loop-${PLATFORM}-(\\d+)$`);
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const SLUG_ID_PATTERN = new RegExp(`^([a-z][a-z0-9-]{0,31})-${PLATFORM}$`);

export function isLoopId(id: unknown): boolean {
  const value = String(id ?? "");
  return ID_PATTERN.test(value) || SLUG_ID_PATTERN.test(value);
}

export function validateSlug(slug: unknown): string | null {
  const value = String(slug ?? "").trim();
  if (!SLUG_PATTERN.test(value) || value.endsWith("-") || value === "loop") return "bad-slug";
  return null;
}

export function loopIdForSlug(slug: unknown): string {
  const value = String(slug ?? "").trim();
  if (!value || validateSlug(value)) return "";
  return `${value}-${PLATFORM}`;
}

export function nextLoopId(loops: LoopMap | null | undefined): string {
  const prefix = `loop-${PLATFORM}-`;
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

export function validateSchedule({ cron }: { cron?: unknown } = {}) {
  if (String(cron ?? "").trim() === "") return "cron-required";
  const parsed = parseCron(cron);
  if (!parsed) return "bad-cron";
  return Number.isFinite(cronNext(parsed, Date.now())) ? null : "never-fires";
}

export function normalizeLoopTitle(title: unknown): string | null {
  const value = String(title ?? "").trim();
  return value || null;
}

export function validateLoopTitle(title: unknown): string | null {
  const value = normalizeLoopTitle(title);
  if (!value) return null;
  return Buffer.byteLength(value) > MAX_TITLE_BYTES ? "title-too-long" : null;
}

export function loopDir(configDir: unknown, id: unknown): string {
  return join(String(configDir ?? ""), "prompts", "loops", String(id ?? ""));
}

export function canonicalPromptPath(configDir: unknown, id: unknown): string {
  return join(loopDir(configDir, id), "prompt.md");
}

export function validateLoopPrompt({ id, configDir }: { id?: unknown; configDir?: unknown } = {}) {
  if (!isLoopId(id)) return "bad-loop-id";
  return validatePromptFile(canonicalPromptPath(configDir, id));
}

export function loopBotId(loop: Pick<Loop, "botId"> | null | undefined): string {
  const id = String(loop?.botId ?? "pi").trim();
  return id || "pi";
}

/** The shape a bot id has to have before anyone asks whether that bot exists. */
export function validateBotId(botId: unknown): string | null {
  const value = String(botId ?? "").trim();
  if (!value) return "bot-required";
  return BOT_ID_PATTERN.test(value) ? null : "bad-bot";
}

export function createLoop({ id, configDir, cron = null, title = null, botId = "pi", createdBy = null, nowIso }: { id: string; configDir: unknown; cron?: unknown; title?: unknown; botId?: string; createdBy?: unknown; nowIso: string }) {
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
