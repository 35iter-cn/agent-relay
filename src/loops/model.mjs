import { join, resolve } from "node:path";
import { BOT_ID_PATTERN } from "../config.mjs";
import { PLATFORMS } from "../platforms/contract.mjs";
import { cronNext, parseCron } from "./cron.mjs";
import { validatePromptFile } from "./prompt.mjs";

export const MAX_LOOPS = 20;
export const MAX_PROMPT_BYTES = 4 * 1024;
export const MAX_TITLE_BYTES = 80;

const ID_PATTERN = /^loop-([a-z]+)-(\d+)$/;
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const SLUG_ID_PATTERN = new RegExp(`^([a-z][a-z0-9-]{0,31})-(${[...PLATFORMS].sort((a, b) => b.length - a.length).join("|")})$`);

export function platformOfLoopId(id) {
  const value = String(id ?? "");
  const legacy = ID_PATTERN.exec(value);
  if (legacy) return legacy[1];
  const slug = SLUG_ID_PATTERN.exec(value);
  return slug ? slug[2] : null;
}

export function isLoopId(id) {
  const value = String(id ?? "");
  return ID_PATTERN.test(value) || SLUG_ID_PATTERN.test(value);
}

export function validateSlug(slug) {
  const value = String(slug ?? "").trim();
  if (!SLUG_PATTERN.test(value) || value.endsWith("-") || value === "loop") return "bad-slug";
  return null;
}

export function loopIdForSlug(slug, platform) {
  const value = String(slug ?? "").trim();
  if (!value || validateSlug(value)) return "";
  return `${value}-${platform}`;
}

export function nextLoopId(loops, platform) {
  const prefix = `loop-${platform}-`;
  let max = 0;
  for (const id of Object.keys(loops ?? {})) {
    if (!id.startsWith(prefix)) continue;
    const seq = Number(id.slice(prefix.length));
    if (Number.isFinite(seq) && seq > max) max = seq;
  }
  return `${prefix}${max + 1}`;
}

export function activeLoopCount(loops) {
  return Object.values(loops ?? {}).filter((loop) => loop && loop.state !== "deleted").length;
}

export function validateSchedule({ cron } = {}) {
  if (String(cron ?? "").trim() === "") return "cron-required";
  const parsed = parseCron(cron);
  if (!parsed) return "bad-cron";
  return Number.isFinite(cronNext(parsed, Date.now())) ? null : "never-fires";
}

export function validatePrompt(prompt) {
  const body = String(prompt ?? "").trim();
  if (!body) return "empty-prompt";
  return Buffer.byteLength(body) > MAX_PROMPT_BYTES ? "prompt-too-long" : null;
}

export function normalizeLoopTitle(title) {
  const value = String(title ?? "").trim();
  return value || null;
}

export function validateLoopTitle(title) {
  const value = normalizeLoopTitle(title);
  if (!value) return null;
  return Buffer.byteLength(value) > MAX_TITLE_BYTES ? "title-too-long" : null;
}

export function canonicalPromptPath(configDir, id) {
  return join(String(configDir ?? ""), "prompts", "loops", String(id ?? ""), "prompt.md");
}

export function validateLoopPromptSource({ id, prompt, promptFile, configDir, allowInline = false } = {}) {
  const file = String(promptFile ?? "").trim();
  const text = String(prompt ?? "").trim();
  if (file) {
    if (!isLoopId(id)) return "bad-loop-id";
    if (resolve(file) !== resolve(canonicalPromptPath(configDir, id))) return "prompt-file-not-canonical";
    return validatePromptFile(file);
  }
  if (text) return allowInline ? validatePrompt(text) : "inline-prompt-refused";
  return "empty-prompt";
}

export function validateLoopPrompt({ prompt, promptFile } = {}) {
  const file = String(promptFile ?? "").trim();
  if (file) return validatePromptFile(file);
  return validatePrompt(prompt);
}

export function validateLoopChange(change = {}) {
  const refused = validateSchedule(change.schedule ?? {}) ?? validateLoopPrompt(change);
  return refused ?? null;
}

export function loopBotId(loop) {
  const id = String(loop?.botId ?? "pi").trim();
  return id || "pi";
}

/** The shape a bot id has to have before anyone asks whether that bot exists. */
export function validateBotId(botId) {
  const value = String(botId ?? "").trim();
  if (!value) return "bot-required";
  return BOT_ID_PATTERN.test(value) ? null : "bad-bot";
}

export function createLoop({ id, prompt, promptFile = null, promptInline = false, cron = null, title = null, botId = "pi", createdBy = null, nowIso }) {
  const file = String(promptFile ?? "").trim();
  const text = file ? "" : String(prompt ?? "").trim();
  return {
    id,
    title: normalizeLoopTitle(title),
    prompt: text,
    promptFile: file || null,
    promptInline: file ? false : Boolean(promptInline && text),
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
