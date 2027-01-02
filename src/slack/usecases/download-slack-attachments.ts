import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "../../shared/errors.ts";
import { log } from "../../shared/log.ts";
import { MAX_ATTACHMENTS, MAX_BYTES, fileOf } from "../model/attachments.ts";
import { extFor, uploadDirFor } from "../adapters/uploads.ts";
import type { SlackFile } from "../types.ts";
import type { SlackWorkspace } from "../adapters/workspace.ts";

const DOWNLOAD_TIMEOUT_MS = 15_000;

export interface AttachmentDownload {
  kind: string;
  path: string;
  name: string | null;
  mime: string;
}

export class DownloadSlackAttachments {
  constructor(private readonly slackWorkspace: SlackWorkspace) {}

  private async resolveFile(
    file: unknown,
    botId: string | null,
  ): Promise<{
    key: string;
    url: string | null;
    name: string | null;
    mime: string;
    size: number;
    file?: SlackFile;
  }> {
    const base = fileOf(file);
    if (base.url) return base;
    const api = this.slackWorkspace.apiForBot(botId);
    if (!api) throw new Error("no Slack API for files.info");
    const res = await api("files.info", { file: base.key });
    if (!res?.ok) throw new Error(`files.info ${res?.error ?? "unknown"}`);
    return fileOf(res.file);
  }

  private async fetchBytes(
    url: string,
    botToken: string | null,
  ): Promise<{ bytes: Buffer; type: string }> {
    const res = await this.slackWorkspace.fetchFn(url, {
      headers: { Authorization: `Bearer ${botToken}` },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    const type = String(res.headers?.get("content-type") ?? "")
      .split(";")[0]
      .trim();
    if (!res.ok) throw new Error(`download ${res.status}`);
    if (type === "text/html") throw new Error("download html: bot is missing files:read");
    return { bytes: Buffer.from(await res.arrayBuffer()), type };
  }

  async execute(
    files: unknown[],
    channel: string | null = null,
    botId: string | null = null,
  ): Promise<{ saved: AttachmentDownload[]; failed: unknown[]; truncated: number }> {
    const all = Array.isArray(files) ? files.slice() : [];
    const picked = all.slice(0, MAX_ATTACHMENTS);
    const targetChannel = String(channel ?? this.slackWorkspace.defaultChannel ?? "");
    const dir = uploadDirFor(this.slackWorkspace.relayConfig.configDir, targetChannel);
    const bot = this.slackWorkspace.botOf(botId);
    const token = bot?.botToken ?? null;
    const saved: AttachmentDownload[] = [];
    const failed: unknown[] = [];
    for (const file of picked) {
      try {
        const item = await this.resolveFile(file, botId);
        if (item.size && item.size > MAX_BYTES) throw new Error(`too-large ${item.size}`);
        const { bytes, type } = await this.fetchBytes(item.url as string, token);
        const mime = item.mime || type;
        const target = join(dir, `${item.key.slice(0, 12)}.${extFor(mime, item.name)}`);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(target, bytes, { mode: 0o600 });
        saved.push({
          kind: mime.startsWith("image/") ? "image" : "file",
          path: target,
          name: item.name,
          mime,
        });
      } catch (error) {
        log(
          "error",
          "attachment",
          String((file as { id?: unknown } | null)?.id ?? ""),
          errorMessage(error),
        );
        failed.push(file);
      }
    }
    return { saved, failed, truncated: Math.max(0, all.length - picked.length) };
  }
}
