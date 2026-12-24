import { createHash } from "node:crypto";
import { chunkText } from "../../infra/shared/chunk.ts";
import { mediaHash } from "./media.ts";

export function hashOf(text: unknown): string {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

export function deliveryError(message: unknown, { retryable = true, code = null }: { retryable?: boolean; code?: unknown } = {}) {
  const error = new Error(String(message));
  (error as any).retryable = retryable;
  (error as any).code = code;
  return error;
}

export function isRetryable(error: any): boolean {
  return error?.retryable !== false;
}

export const DELIVERY_RETRY_WINDOW_MS = 5 * 60_000;
export const DELIVERY_RETRY_INTERVAL_MS = 30_000;

// An upload that failed is not a connection that blipped: slower retries, longer window.
export const MEDIA_RETRY_WINDOW_MS = 15 * 60_000;
export const MEDIA_RETRY_INTERVAL_MS = 60_000;

export function planParts({ answer, parts = [], chunkLimit, canEdit = false, media = null }: { answer?: unknown; parts?: any[]; chunkLimit: number; canEdit?: boolean; media?: any }) {
  if (answer == null) return [];
  const files = media?.files ?? [];
  const chunks = chunkText(String(answer), chunkLimit).filter((text) => !files.length || text.trim());
  const steps: any[] = chunks.map((text, i) => {
    const sent = parts.find((part) => part.i === i);
    if (!sent) return { i, text, action: "send" };
    if (sent.hash === hashOf(text)) return sent.uncertainSince ? { i, text, action: "locate-or-send", since: sent.uncertainSince } : { i, action: "skip" };
    if (canEdit && sent.messageId) return { i, text, action: "edit", messageId: sent.messageId };
    return { i, action: "skip" };
  });
  if (!files.length) return steps;
  const i = chunks.length;
  const hash = mediaHash(files);
  const sent = parts.find((part) => part.kind === "media");
  steps.push({ i, kind: "media", files, hash, action: sent?.hash === hash ? "skip" : "send" });
  return steps;
}
