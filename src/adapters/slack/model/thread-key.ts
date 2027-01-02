const MESSAGE_TS = /^\d{10}\.\d+$/;
const SESSION_KEY = /^slack-(\d+)-([a-z][a-z0-9-]{0,15})$/;

export function sessionFor(thread: string, botId: string | null): string {
  const existing = parseSessionKey(thread);
  if (existing) {
    const next = botId == null ? null : String(botId).trim();
    if (next && next !== existing.botId) return `slack-${existing.tsDigits}-${next}`;
    return String(thread);
  }
  const id = String(botId ?? "pi").trim() || "pi";
  return `slack-${String(thread).replaceAll(".", "")}-${id}`;
}

export function resolveThread(key: unknown): string | null {
  const value = String(key ?? "").trim();
  if (MESSAGE_TS.test(value)) return value;
  const parsed = parseSessionKey(value);
  if (!parsed) return null;
  const digits = parsed.tsDigits;
  if (digits.length <= 10) return null;
  return `${digits.slice(0, 10)}.${digits.slice(10)}`;
}

export function parseSessionKey(key: unknown): { tsDigits: string; botId: string } | null {
  const match = String(key ?? "").match(SESSION_KEY);
  if (!match) return null;
  return { tsDigits: match[1], botId: match[2] };
}
