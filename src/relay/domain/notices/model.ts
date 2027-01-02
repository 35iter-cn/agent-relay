export interface Notice {
  id: string;
  platform: string;
  messageId: string | null;
  channel: string | null;
  sentAt: string;
  code?: string;
  botId?: string | null;
  text: string;
  prompt: string;
}

export interface NoticeInput {
  head?: string;
  text?: string;
  prompt?: string;
  channel?: string | null;
  group?: string;
  botId?: string | null;
  thread?: string | null;
  at?: number | null;
}

export function withHead(head: unknown, text: unknown): string {
  const label = String(head ?? "").trim();
  const body = String(text ?? "").trim();
  return body ? `${label}\n${body}` : label;
}

export function headCode(head: unknown): string | null {
  return /^([EN]\d{4}):/.exec(String(head ?? "").trim())?.[1] ?? null;
}

export const MAX_PROMPT_BYTES = 8 * 1024;

export function truncatePrompt(prompt: unknown, limit: number = MAX_PROMPT_BYTES) {
  const text = String(prompt ?? "");
  const bytes = new TextEncoder().encode(text).length;
  if (bytes <= limit) return { prompt: text, truncated: false };
  let length = text.length;
  while (length > 0 && new TextEncoder().encode(text.slice(0, length)).length > limit) {
    length = Math.floor(length * 0.9);
  }
  return { prompt: text.slice(0, length), truncated: true };
}

export function parseNoticeId(id: unknown): number | null {
  const raw = String(id ?? "").trim();
  if (!raw) return null;
  const stripped = raw.replace(/^ntc-/i, "");
  const n = Number(stripped);
  return Number.isInteger(n) && n > 0 ? n : null;
}
