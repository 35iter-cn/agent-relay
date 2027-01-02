import { timeZone } from "../../../shared/time.ts";

interface ParsedCron {
  minute: Set<number>;
  hour: Set<number>;
  day: Set<number> | "L";
  month: Set<number>;
  weekday: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

const ITEM = /^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?$/;
const cache = new Map<string, ParsedCron | null>();
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(zone, f);
  }
  return f;
}

function partsAt(ms: number, zone: string) {
  const out: Record<string, number> = {};
  for (const part of formatter(zone).formatToParts(new Date(ms))) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour,
    minute: out.minute,
    second: out.second,
  };
}

function epochOfLocal(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  zone: string,
): number {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const p = partsAt(guess, zone);
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const offset = seen - guess;
    const next = target - offset;
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

function parseField(
  field: string,
  min: number,
  max: number,
  { sundaySeven = false }: { sundaySeven?: boolean } = {},
): Set<number> | null {
  const values = new Set<number>();
  for (const item of field.split(",")) {
    if (!ITEM.test(item)) return null;
    let range = item;
    let step = 1;
    const slash = item.indexOf("/");
    if (slash >= 0) {
      range = item.slice(0, slash);
      step = Number(item.slice(slash + 1));
      if (!Number.isInteger(step) || step <= 0) return null;
      if (slash > 0 && range !== "*" && !range.includes("-")) return null;
    }
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-").map(Number);
      lo = a;
      hi = b;
    } else {
      lo = Number(range);
      hi = lo;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi)
      return null;
    for (let v = lo; v <= hi; v += step) values.add(sundaySeven && v === 7 ? 0 : v);
  }
  return values.size ? values : null;
}

function compile(text: string): ParsedCron | null {
  const fields = text.split(" ");
  if (fields.length !== 5) return null;
  const [minuteF, hourF, dayF, monthF, weekdayF] = fields;
  const minute = parseField(minuteF, 0, 59);
  const hour = parseField(hourF, 0, 23);
  let day: Set<number> | "L" | null;
  if (dayF === "L") day = "L";
  else day = parseField(dayF, 1, 31);
  const month = parseField(monthF, 1, 12);
  const weekday = parseField(weekdayF, 0, 7, { sundaySeven: true });
  if (!minute || !hour || !day || !month || !weekday) return null;
  if (dayF === "L" && (dayF.includes(",") || false)) return null;
  return {
    minute,
    hour,
    day,
    month,
    weekday,
    dayRestricted: dayF !== "*",
    weekdayRestricted: weekdayF !== "*",
  };
}

export function parseCron(expr: unknown): ParsedCron | null {
  const text = String(expr ?? "")
    .trim()
    .replace(/\s+/g, " ");
  const key = `${timeZone()}\n${text}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  const parsed = compile(text);
  if (cache.size > 256) cache.clear();
  cache.set(key, parsed);
  return parsed;
}

function dayMatches(parsed: ParsedCron, year: number, month: number, day: number): boolean {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const domMatch = parsed.day === "L" ? day === last : parsed.day.has(day);
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const dowMatch = parsed.weekday.has(dow);
  if (parsed.dayRestricted && parsed.weekdayRestricted) return domMatch || dowMatch;
  if (parsed.dayRestricted) return domMatch;
  if (parsed.weekdayRestricted) return dowMatch;
  return true;
}

export function cronNext(parsed: ParsedCron | null, fromMs: number): number {
  if (!parsed || !Number.isFinite(fromMs)) return Number.POSITIVE_INFINITY;
  const zone = timeZone();
  const start = partsAt(fromMs, zone);
  const startMinuteEpoch = epochOfLocal(
    start.year,
    start.month,
    start.day,
    start.hour,
    start.minute,
    zone,
  );
  let cursor = startMinuteEpoch + 60_000;
  const hours = [...parsed.hour].sort((a, b) => a - b);
  const minutes = [...parsed.minute].sort((a, b) => a - b);
  const maxYear = start.year + 8;
  while (true) {
    const p = partsAt(cursor, zone);
    if (p.year > maxYear) return Number.POSITIVE_INFINITY;
    if (!parsed.month.has(p.month)) {
      const nextMonth = p.month === 12 ? 1 : p.month + 1;
      const nextYear = p.month === 12 ? p.year + 1 : p.year;
      cursor = epochOfLocal(nextYear, nextMonth, 1, 0, 0, zone);
      continue;
    }
    if (!dayMatches(parsed, p.year, p.month, p.day)) {
      const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
      cursor = epochOfLocal(
        nextDay.getUTCFullYear(),
        nextDay.getUTCMonth() + 1,
        nextDay.getUTCDate(),
        0,
        0,
        zone,
      );
      continue;
    }
    const hourHit = hours.find((h) => h >= p.hour);
    if (hourHit === undefined) {
      const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
      cursor = epochOfLocal(
        nextDay.getUTCFullYear(),
        nextDay.getUTCMonth() + 1,
        nextDay.getUTCDate(),
        0,
        0,
        zone,
      );
      continue;
    }
    if (hourHit > p.hour) {
      cursor = epochOfLocal(p.year, p.month, p.day, hourHit, minutes[0], zone);
    } else {
      const minuteHit = minutes.find((m) => m >= p.minute);
      if (minuteHit === undefined) {
        if (p.hour === 23) {
          const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
          cursor = epochOfLocal(
            nextDay.getUTCFullYear(),
            nextDay.getUTCMonth() + 1,
            nextDay.getUTCDate(),
            0,
            0,
            zone,
          );
          continue;
        }
        const nextHour = hours.find((h) => h > p.hour);
        if (nextHour === undefined) {
          const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
          cursor = epochOfLocal(
            nextDay.getUTCFullYear(),
            nextDay.getUTCMonth() + 1,
            nextDay.getUTCDate(),
            0,
            0,
            zone,
          );
          continue;
        }
        cursor = epochOfLocal(p.year, p.month, p.day, nextHour, minutes[0], zone);
      } else {
        cursor = epochOfLocal(p.year, p.month, p.day, p.hour, minuteHit, zone);
      }
    }
    if (cursor > fromMs) return cursor;
    cursor = startMinuteEpoch + 60_000 > cursor ? startMinuteEpoch + 60_000 : cursor + 60_000;
  }
}
