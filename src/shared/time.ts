// The relay talks wall-clock time in the machine's zone. `configureTimeZone` exists
// for deterministic tests; production never sets it from config.

const DEFAULT_TIME_ZONE = "Asia/Shanghai";

let zone = "";
const formatters = new Map<string, Intl.DateTimeFormat>();

const systemZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_TIME_ZONE;

export function configureTimeZone(value: unknown) {
  zone = String(value ?? "").trim();
  formatters.clear();
}

export function timeZone() {
  return zone || systemZone();
}

// One cached formatter per (locale, options); the zone is whatever is configured now.
export function zoneFormatter(
  locale: string,
  intl: Intl.DateTimeFormatOptions = {},
): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(intl)}`;
  const hit = formatters.get(key);
  if (hit) return hit;
  const made = new Intl.DateTimeFormat(locale, { ...intl, timeZone: timeZone() });
  formatters.set(key, made);
  return made;
}

const DAY_INTS: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };
const STAMP_INTS: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
};

export function localDay(ms: number): string {
  return zoneFormatter("en-CA", DAY_INTS).format(new Date(ms));
}

export function localStamp(ms: number): string {
  return zoneFormatter("sv-SE", STAMP_INTS).format(new Date(ms));
}

export function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

export function parseAt(value: unknown): number | null {
  const at = Date.parse(String(value ?? ""));
  return Number.isFinite(at) ? at : null;
}

function zoneOffset(ms: number): string {
  const name =
    zoneFormatter("en-US", { timeZoneName: "longOffset" })
      .formatToParts(new Date(ms))
      .find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  return name.replace("GMT", "") || "+00:00";
}

/** `YYYY-MM-DDTHH:mm:ss±HH:MM` in the relay zone: no `Z`, always an offset. */
export function localIso(ms: number): string {
  return `${localStamp(ms).replace(" ", "T")}${zoneOffset(ms)}`;
}

const SLACK_TS = /^(\d+)\.(\d{1,6})$/;

/** Seconds.microseconds as an integer microsecond epoch; null when not that form. */
export function parseSlackTs(value: unknown): number | null {
  const match = SLACK_TS.exec(String(value ?? "").trim());
  if (!match) return null;
  return Number(match[1]) * 1_000_000 + Number(match[2].padEnd(6, "0"));
}

/** Milliseconds as Slack-form seconds.microseconds with six fixed fractional digits. */
export function formatSlackTs(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const micros = (ms - seconds * 1000) * 1000;
  return `${seconds}.${String(micros).padStart(6, "0")}`;
}
