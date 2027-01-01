import { sha256Hex } from "../shared/sha256.ts";
import { chunkText } from "../shared/chunk.ts";
import type { MediaFile } from "../shared/messaging.ts";
import type { DeliveryPart, MediaPayload } from "./model.ts";

export const DELIVERY_RETRY_WINDOW_MS = 5 * 60_000;
export const DELIVERY_RETRY_INTERVAL_MS = 30_000;
export const MEDIA_RETRY_WINDOW_MS = 15 * 60_000;
export const MEDIA_RETRY_INTERVAL_MS = 60_000;

export function hashOf(text: unknown): string {
  return sha256Hex(String(text)).slice(0, 16);
}

export function mediaHash(files: MediaFile[]): string {
  const text = files.map((file) => `${file.path}:${file.size}:${file.mtimeMs}`).join("|");
  return sha256Hex(text).slice(0, 16);
}

export interface DeliveryStep {
  seq: number;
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
  parts?: DeliveryPart[];
  chunkLimit: number;
  canEdit?: boolean;
  media?: MediaPayload | null;
}): DeliveryStep[] {
  if (answer == null) return [];
  const files = media?.files ?? [];
  const chunks = chunkText(String(answer), chunkLimit).filter(
    (text) => !files.length || text.trim(),
  );
  const steps: DeliveryStep[] = chunks.map((text, seq) => {
    const sent = parts.find((part) => part.seq === seq && part.kind !== "stream");
    if (!sent) return { seq, text, action: "send" };
    if (sent.hash === hashOf(text))
      return sent.uncertainSince
        ? { seq, text, action: "locate-or-send", since: sent.uncertainSince }
        : { seq, action: "skip" };
    if (canEdit && sent.messageId) return { seq, text, action: "edit", messageId: sent.messageId };
    return { seq, action: "skip" };
  });
  if (!files.length) return steps;
  const seq = chunks.length;
  const hash = mediaHash(files);
  const sent = parts.find((part) => part.kind === "media");
  steps.push({ seq, kind: "media", files, hash, action: sent?.hash === hash ? "skip" : "send" });
  return steps;
}

export function retryPolicy(
  parts: DeliveryPart[],
  answer: string,
  media: MediaPayload | null,
  chunkLimit: number,
) {
  const steps = planParts({
    answer: media ? media.text : answer,
    parts,
    chunkLimit,
    canEdit: true,
    media,
  });
  const missing = new Set<string>();
  for (const step of steps) {
    if (step.action === "skip") continue;
    missing.add(step.kind === "media" ? "media" : "text");
  }
  return missing.size === 1 && missing.has("media")
    ? { windowMs: MEDIA_RETRY_WINDOW_MS, intervalMs: MEDIA_RETRY_INTERVAL_MS }
    : { windowMs: DELIVERY_RETRY_WINDOW_MS, intervalMs: DELIVERY_RETRY_INTERVAL_MS };
}
