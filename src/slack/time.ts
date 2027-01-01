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
