import { sha256Hex } from "../shared/sha256.ts";
import { chunkText } from "../shared/chunk.ts";
import type { JobPart, MediaPayload } from "./types.ts";
import { mediaHash } from "./media.ts";

export function hashOf(text: unknown): string {
  return sha256Hex(String(text)).slice(0, 16);
}

export interface DeliveryError extends Error {
  retryable?: boolean;
  code?: unknown;
}

export function deliveryError(
  message: unknown,
  { retryable = true, code = null }: { retryable?: boolean; code?: unknown } = {},
): DeliveryError {
  const error = new Error(String(message)) as DeliveryError;
  error.retryable = retryable;
  error.code = code;
  return error;
}

export function isRetryable(error: unknown): boolean {
  if (error && typeof error === "object" && "retryable" in error) {
    return (error as { retryable?: boolean }).retryable !== false;
  }
  return true;
}

export const DELIVERY_RETRY_WINDOW_MS = 5 * 60_000;
export const DELIVERY_RETRY_INTERVAL_MS = 30_000;

// An upload that failed is not a connection that blipped: slower retries, longer window.
export const MEDIA_RETRY_WINDOW_MS = 15 * 60_000;
export const MEDIA_RETRY_INTERVAL_MS = 60_000;

export interface DeliveryStep {
  i: number;
  text?: string;
  action: "send" | "locate-or-send" | "edit" | "skip";
  messageId?: string;
  since?: number;
  kind?: "media";
  files?: MediaPayload["files"];
  hash?: string;
}

export function planParts({
  answer,
  parts = [],
  chunkLimit,
  canEdit = false,
  media = null,
}: {
  answer?: unknown;
  parts?: JobPart[];
  chunkLimit: number;
  canEdit?: boolean;
  media?: MediaPayload | null;
}): DeliveryStep[] {
  if (answer == null) return [];
  const files = media?.files ?? [];
  const chunks = chunkText(String(answer), chunkLimit).filter(
    (text) => !files.length || text.trim(),
  );
  const steps: DeliveryStep[] = chunks.map((text, i) => {
    const sent = parts.find((part) => part.i === i && part.kind !== "stream");
    if (!sent) return { i, text, action: "send" };
    if (sent.hash === hashOf(text))
      return sent.uncertainSince
        ? { i, text, action: "locate-or-send", since: sent.uncertainSince }
        : { i, action: "skip" };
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
