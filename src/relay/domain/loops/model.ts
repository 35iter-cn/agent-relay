import { utf8Bytes } from "../../../shared/bytes.ts";
import { BOT_ID_PATTERN } from "../../../shared/patterns.ts";
import { cronNext, parseCron } from "./cron.ts";

export type LoopState = "armed" | "paused" | "deleted";

export const LOOP_ROUNDS_PER_HOUR = 20;
export const MAX_LOOPS = 20;
export const MAX_TITLE_BYTES = 80;

export interface LoopRecord {
  id: string;
  title: string | null;
  cron: string;
  state: LoopState;
  botId: string | null;
  prompt: string | null;
  promptFile: string | null;
  promptInline: boolean;
  createdAt: number;
  lastRunAt: number | null;
  lastRunId: string | null;
  lastRound: number;
  lastOutcome: string | null;
  lastSkipAt: number | null;
  failStreak: number;
  lastMessageId: string | null;
  createdBy: string | null;
}

export interface RoundRecord {
  id: number;
  loopId: string;
  round: number;
  turnId: string | null;
  status: string;
  outcome: string | null;
  trigger: string | null;
  lateMs: number | null;
  error: string | null;
  channel: string | null;
  threadTs: string | null;
  messageId: string | null;
  rootMessageId: string | null;
  lastLine: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export class Loop {
  constructor(readonly state: LoopRecord) {}

  arm(): LoopRecord {
    this.state.state = "armed";
    this.state.failStreak = 0;
    return this.state;
  }

  pause(): LoopRecord {
    this.state.state = "paused";
    return this.state;
  }

  setState(state: LoopState): LoopRecord {
    this.state.state = state;
    if (state === "armed") this.state.failStreak = 0;
    return this.state;
  }

  recordRound(round: number, runId: string, at: number): LoopRecord {
    this.state.lastRound = round;
    this.state.lastRunId = runId;
    this.state.lastRunAt = at;
    this.state.lastOutcome = null;
    return this.state;
  }

  recordOutcome(outcome: string, messageId: string | null, countStreak = true): LoopRecord {
    this.state.lastOutcome = outcome;
    this.state.lastMessageId = messageId;
    if (countStreak) this.state.failStreak = outcome === "failed" ? this.state.failStreak + 1 : 0;
    return this.state;
  }

  markSkipped(at: number): LoopRecord {
    this.state.lastSkipAt = at;
    return this.state;
  }
}

export function roundKeyFor(loopId: string, round: number): string {
  return `${loopId}-r${round}`;
}

export function roundTitle(loop: Pick<LoopRecord, "id" | "title">, round: number): string {
  const name = String(loop?.title ?? "").trim() || loop.id;
  return `${name} · round ${round}`;
}

export function truncateOutput(text: unknown, limit: number = 32 * 1024): string {
  const value = String(text ?? "");
  if (utf8Bytes(value) <= limit) return value;
  let length = value.length;
  while (length > 0 && utf8Bytes(value.slice(0, length)) > limit) length = Math.floor(length * 0.9);
  return value.slice(0, length);
}

const DEFAULT_PLATFORM = "slack";
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export function isLoopId(id: unknown, platform: string = DEFAULT_PLATFORM): boolean {
  const value = String(id ?? "");
  return (
    new RegExp(`^loop-${platform}-(\\d+)$`).test(value) ||
    new RegExp(`^([a-z][a-z0-9-]{0,31})-${platform}$`).test(value)
  );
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

export function nextLoopId(loops: LoopRecord[], platform: string = DEFAULT_PLATFORM): string {
  const prefix = `loop-${platform}-`;
  let max = 0;
  for (const loop of loops) {
    if (!loop.id.startsWith(prefix)) continue;
    const seq = Number(loop.id.slice(prefix.length));
    if (Number.isFinite(seq) && seq > max) max = seq;
  }
  return `${prefix}${max + 1}`;
}

export function activeLoopCount(loops: LoopRecord[]): number {
  return loops.filter((loop) => loop.state !== "deleted").length;
}

export function validateSchedule({ cron, nowMs }: { cron?: unknown; nowMs?: number } = {}) {
  if (String(cron ?? "").trim() === "") return "cron-required";
  const parsed = parseCron(cron);
  if (!parsed) return "bad-cron";
  if (nowMs == null) return null;
  return Number.isFinite(cronNext(parsed, nowMs)) ? null : "never-fires";
}

export function validateLoopTitle(title: unknown): string | null {
  const value = String(title ?? "").trim();
  if (!value) return null;
  return utf8Bytes(value) > MAX_TITLE_BYTES ? "title-too-long" : null;
}

export function loopBotId(loop: { botId?: string | null } | null | undefined): string {
  const id = String(loop?.botId ?? "pi").trim();
  return id || "pi";
}

export function validateBotId(botId: unknown): string | null {
  const value = String(botId ?? "").trim();
  if (!value) return "bot-required";
  return BOT_ID_PATTERN.test(value) ? null : "bad-bot";
}

export function loopDueAt(
  loop: Pick<LoopRecord, "state" | "cron" | "lastRunAt" | "createdAt" | "lastSkipAt">,
): number {
  const run = loop.lastRunAt ?? loop.createdAt;
  const dropped = loop.lastSkipAt ?? Number.NaN;
  const anchor = Number.isFinite(dropped) && dropped > run ? dropped : run;
  const parsed = parseCron(loop.cron);
  return parsed ? cronNext(parsed, anchor) : Number.POSITIVE_INFINITY;
}

export function loopLateMs(loop: LoopRecord, nowMs: number): number {
  const due = loopDueAt(loop);
  return Number.isFinite(due) ? Math.max(0, nowMs - due) : 0;
}

export function roundSkipReason({
  loop,
  nowMs,
  openTurn,
  running,
  maxWorkers,
  roundsLastHour,
  hourLimit = LOOP_ROUNDS_PER_HOUR,
}: {
  loop: LoopRecord;
  nowMs: number;
  openTurn: boolean;
  running: number;
  maxWorkers?: number;
  roundsLastHour: number;
  hourLimit?: number;
}): string | null {
  if (loop.state !== "armed") return "state";
  if (nowMs < loopDueAt(loop)) return "not-due";
  if (openTurn) return "busy";
  if (maxWorkers != null && running >= maxWorkers) return "workers";
  if (roundsLastHour >= hourLimit) return "throttled";
  return null;
}

export function createLoop(input: {
  id: string;
  title?: unknown;
  cron: unknown;
  botId?: string;
  prompt?: string;
  promptFile?: string | null;
  promptInline?: boolean;
  createdBy?: string | null;
  now: number;
}): LoopRecord {
  return {
    id: input.id,
    title: String(input.title ?? "").trim() || null,
    cron: String(input.cron ?? ""),
    state: "armed",
    botId: loopBotId({ botId: input.botId ?? "pi" }),
    prompt: input.prompt ?? null,
    promptFile: input.promptFile ?? null,
    promptInline: input.promptInline ?? false,
    createdAt: input.now,
    lastRunAt: null,
    lastRunId: null,
    lastRound: 0,
    lastOutcome: null,
    lastSkipAt: null,
    failStreak: 0,
    lastMessageId: null,
    createdBy: input.createdBy ?? null,
  };
}
