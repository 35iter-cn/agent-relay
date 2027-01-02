import { sha256Hex } from "../../../shared/sha256.ts";
import { chunkText } from "../../../shared/chunk.ts";
import type { MediaFile } from "../../../shared/messaging.ts";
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
  blocks?: unknown[];
  action: "send" | "locate-or-send" | "edit" | "skip";
  messageId?: string;
  since?: number;
  kind?: "media";
  files?: MediaPayload["files"];
  hash?: string;
}

export interface RenderedPart {
  text: string;
  blocks?: unknown[];
  hash?: string;
}

export function planParts({
  answer,
  rendered,
  parts = [],
  chunkLimit,
  canEdit = false,
  media = null,
}: {
  answer?: unknown;
  rendered?: RenderedPart[];
  parts?: DeliveryPart[];
  chunkLimit: number;
  canEdit?: boolean;
  media?: MediaPayload | null;
}): DeliveryStep[] {
  if (answer == null && rendered === undefined) return [];
  const files = media?.files ?? [];
  const chunks: RenderedPart[] = rendered
    ? rendered.filter((part) => !files.length || part.text.trim())
    : chunkText(String(answer ?? ""), chunkLimit)
        .filter((text) => !files.length || text.trim())
        .map((text) => ({ text }));
  const steps: DeliveryStep[] = chunks.map((part, seq) => {
    const text = part.text;
    const hash = part.hash ?? hashOf(text);
    const extra = rendered ? { blocks: part.blocks, hash } : {};
    const sent = parts.find((part) => part.seq === seq && part.kind !== "stream");
    if (!sent) return { seq, text, ...extra, action: "send" };
    if (sent.uncertainSince)
      return { seq, text, ...extra, action: "locate-or-send", since: sent.uncertainSince };
    if (sent.hash === hash) return { seq, action: "skip" };
    if (canEdit && sent.messageId)
      return { seq, text, ...extra, action: "edit", messageId: sent.messageId };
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
  rendered?: RenderedPart[],
) {
  const steps = planParts({
    answer: media ? media.text : answer,
    rendered,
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
