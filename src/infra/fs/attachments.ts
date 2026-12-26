import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { mimeForExt } from "../../domain/shared/mime.ts";

export interface AttachmentFile {
  path: string;
  mime?: string;
  kind?: string;
}

export function expandAttachments({
  prompt,
  attachments,
  includeText = true,
}: {
  prompt: string;
  attachments?: unknown[];
  includeText?: boolean;
}) {
  const images: Array<{ type: string; data: string; mimeType: string; path: string }> = [];
  const others: string[] = [];
  const demoted: string[] = [];
  for (const raw of attachments ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const file = raw as Partial<AttachmentFile>;
    if (!file.path) continue;
    const mime = String(file.mime ?? "");
    if (mime.startsWith("image/") || file.kind === "image") {
      const mimeType = mime.startsWith("image/")
        ? mime
        : mimeForExt(extname(file.path).replace(/^\./, ""));
      if (!mimeType) {
        demoted.push(file.path);
        continue;
      }
      try {
        images.push({
          type: "image",
          data: readFileSync(file.path).toString("base64"),
          mimeType,
          path: file.path,
        });
      } catch {
        demoted.push(file.path);
      }
      continue;
    }
    others.push(file.path);
  }
  let text: string = includeText && others.length ? `${prompt}\n\n${others.join("\n")}` : prompt;
  if (demoted.length) text = `${text}\n\n${demoted.join("\n")}`;
  return { text, images };
}
