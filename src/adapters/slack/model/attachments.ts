import type { SlackFile } from "../types.ts";

export const MAX_ATTACHMENTS = 4;
export const MAX_BYTES = 20 * 1024 * 1024;

export function fileOf(file: unknown): {
  key: string;
  url: string | null;
  name: string | null;
  mime: string;
  size: number;
} {
  const source = (file ?? {}) as SlackFile;
  return {
    key: String(source?.id ?? ""),
    url: source?.url_private_download ?? source?.url_private ?? null,
    name: typeof source?.name === "string" ? source.name : null,
    mime: String(source?.mimetype ?? "")
      .split(";")[0]
      .trim(),
    size: Number(source?.size ?? 0),
  };
}

export function composeText(
  stripped: string,
  parsed: { saved: unknown[]; failed: unknown[]; truncated: number },
  limit: number = MAX_ATTACHMENTS,
): string {
  const notes: string[] = [];
  if (!stripped) notes.push(`(sent ${parsed.saved.length} attachments, no text)`);
  if (parsed.failed.length)
    notes.push(`(${parsed.failed.length} attachments failed to download and could not be viewed)`);
  if (parsed.truncated)
    notes.push(
      `(${parsed.truncated} more attachments were not processed; the per-message limit is ${limit})`,
    );
  return [stripped, ...notes].filter(Boolean).join("\n");
}

export function shouldAlertFiles(parsed: { failed: unknown[]; saved: unknown[] }): boolean {
  return parsed.failed.length > 0 && parsed.saved.length === 0;
}
