import { Cron } from "croner";
import { timeZone } from "../../domain/shared/time.ts";

// One item of a field: `*`, `5`, `1-5`, `*/5`, `1-5/2`; a field is items joined by commas.
// The library knows far more — W, #, 5L, L-3, a seconds field, @daily — and accepting
// more than we document is how the grammar stops being a promise. The allowlist is the
// grammar; croner only does the calendar arithmetic behind it.
const ITEM = /^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?$/;

// Parsed expressions by zone and text. The zone is part of the key because
// `configureTimeZone` changes what the same string means.
const cache = new Map<string, Cron | null>();

function shape(text: string): boolean {
  const fields = text.split(" ");
  if (fields.length !== 5) return false;
  return fields.every((field, index) =>
    (index === 2 && field === "L") || field.split(",").every((item) => ITEM.test(item)));
}

export function parseCron(expr: unknown): Cron | null {
  const text = String(expr ?? "").trim().replace(/\s+/g, " ");
  const key = `${timeZone()}\n${text}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  let parsed: Cron | null = null;
  if (shape(text)) {
    try {
      // paused: this module only ever asks for the next point; the daemon owns the clock.
      parsed = new Cron(text, { paused: true, timezone: timeZone() });
    } catch {
      parsed = null;
    }
  }
  if (cache.size > 256) cache.clear();
  cache.set(key, parsed);
  return parsed;
}

export function cronNext(parsed: Cron | null, fromMs: number): number {
  if (!parsed || !Number.isFinite(fromMs)) return Number.POSITIVE_INFINITY;
  const at = parsed.nextRun(new Date(fromMs));
  return at ? at.getTime() : Number.POSITIVE_INFINITY;
}
