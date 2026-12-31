import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { deliveryError } from "../../domain/jobs/delivery.ts";
import { normalizeSlackMarkdown } from "./presenter.ts";
import { unquoteMentions } from "./mentions.ts";
import { MAX_ATTACHMENTS, MAX_BYTES, extFor, uploadDirFor } from "./uploads.ts";
import { replyText } from "../../domain/replies.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { log } from "../../application/shared/log.ts";
import type { RelayConfig } from "../../application/contracts/config.ts";
import type { MediaFile } from "../../domain/jobs/types.ts";
import type { ProgressMark } from "../../application/contracts/messaging.ts";
import { AGENT_STATUS_REFRESH_MS } from "../../application/shared/limits.ts";
import type {
  SlackApiFn,
  SlackApiResult,
  SlackContext,
  SlackFetch,
  SlackFile,
  SlackMessage,
  SlackProgress,
  SlackUploaderCtx,
} from "./types.ts";

export const CHUNK_LIMIT = 8_000;
const DOWNLOAD_TIMEOUT_MS = 15_000;
export const FILES_ALERT =
  "relay: Slack attachment download failed — check that the app has files:read and has been reinstalled";
const PERMANENT_REPLY_ERRORS = new Set([
  "invalid_thread_ts",
  "thread_not_found",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "is_read_only",
  "missing_scope",
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "account_inactive",
]);
const LOCATE_SKEW_MS = 5_000;
const LOCATE_MIN_CHARS = 24;
const LOCATE_LIMIT = 50;
const PERMISSION_ERRORS = new Set([
  "missing_scope",
  "not_allowed_token_type",
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
]);
const AGENT_STATUS_ERRORS = new Set([
  "missing_scope",
  "not_allowed_token_type",
  "not_authorized",
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
]);

export const MEDIA_ALERT =
  "relay: Slack attachment failed to send — check that the app has files:write and has been reinstalled";

function slackFailure(message: string, slackError: unknown): Error & { slackError: unknown } {
  return Object.assign(new Error(message), { slackError });
}

type UploaderCtx = SlackUploaderCtx;
export function createMediaUploader({
  defaultChannel,
  token,
  reply,
  fetchFn = fetch,
  alertOnce = () => {},
}: {
  defaultChannel: string | null;
  token: string | null;
  reply: (ctx: UploaderCtx, text: string) => Promise<{ messageId: string | null }>;
  fetchFn?: SlackFetch;
  alertOnce: (kind: string, text: string) => void;
}) {
  async function form(method: string, body: URLSearchParams): Promise<SlackApiResult> {
    const res = await fetchFn(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });
    return (await res
      .json()
      .catch(() => ({ ok: false, error: "unreadable-body" }))) as SlackApiResult;
  }

  async function uploadFile(file: { path: string; name: string }): Promise<string> {
    const bytes = readFileSync(file.path);
    const ticket = await form(
      "files.getUploadURLExternal",
      new URLSearchParams({ filename: file.name, length: String(bytes.byteLength) }),
    );
    if (!ticket?.ok)
      throw slackFailure(`getUploadURLExternal ${ticket?.error ?? "unknown"}`, ticket?.error);
    const put = await fetchFn(String(ticket.upload_url ?? ""), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
    });
    if (!put?.ok) throw new Error(`upload ${put?.status ?? "failed"}`);
    return String(ticket.file_id ?? "");
  }

  async function complete(ctx: UploaderCtx, ids: string[]): Promise<SlackApiResult> {
    const body = new URLSearchParams({
      files: JSON.stringify(ids.map((id) => ({ id }))),
      channel_id: String(ctx?.channel ?? defaultChannel ?? ""),
    });
    if (ctx?.replyTo) body.set("thread_ts", ctx.replyTo);
    const parsed = await form("files.completeUploadExternal", body);
    if (!parsed.ok)
      throw slackFailure(`completeUploadExternal ${parsed.error ?? "unknown"}`, parsed.error);
    return parsed;
  }

  async function degrade(
    ctx: UploaderCtx,
    files: MediaFile[],
    reason: string,
  ): Promise<{ messageId: null; degraded: boolean }> {
    alertOnce("media", MEDIA_ALERT);
    log("warn", "postMedia-degrade", `files=${files.length}`, reason);
    await reply(ctx, replyText("E4001", Date.now()));
    return { messageId: null, degraded: true };
  }

  return async function postMedia(
    ctx: UploaderCtx,
    files: MediaFile[],
  ): Promise<{ messageId: null; degraded: boolean }> {
    if (!token) return degrade(ctx, files, "missing bot token");
    try {
      const ids: string[] = [];
      for (const file of files) ids.push(await uploadFile(file));
      await complete(ctx, ids);
      return { messageId: null, degraded: false };
    } catch (error) {
      if (!PERMISSION_ERRORS.has((error as { slackError?: string })?.slackError ?? "")) throw error;
      log("warn", "postMedia", String((error as { slackError?: string })?.slackError ?? error));
      return degrade(ctx, files, "Slack authorization is missing files:write");
    }
  };
}

const MARKDOWN_REJECTED = new Set([
  "msg_too_long",
  "invalid_arguments",
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_blocks_too_long",
]);

export async function sendMarkdown(
  api: SlackApiFn,
  method: string,
  { text, ...rest }: { text: string } & Record<string, unknown>,
): Promise<SlackApiResult> {
  const source = normalizeSlackMarkdown(unquoteMentions(text));
  const res = await api(method, { ...rest, markdown_text: source });
  if (res.ok || !MARKDOWN_REJECTED.has(res.error ?? "")) return res;
  log("warn", "markdown-rejected", method, res.error ?? "");
  return api(method, { ...rest, text: source });
}

export interface RuntimeDeps {
  api: SlackApiFn | null;
  defaultChannel: string | null;
  statusRefreshMs?: number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

type StatusEntry = {
  channel: string;
  thread: string;
  jobs: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
};

export function createRuntime({
  api,
  defaultChannel,
  statusRefreshMs = AGENT_STATUS_REFRESH_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}: RuntimeDeps) {
  const statuses = new Map<string, StatusEntry>();
  const statusChains = new Map<string, Promise<SlackApiResult>>();
  let statusFailureLogged = false;

  function statusTarget(
    ctx: SlackContext,
  ): { channel: string; thread: string; key: string } | null {
    const channel = ctx?.channel ?? defaultChannel;
    const thread = ctx?.thread ?? ctx?.replyTo ?? ctx?.messageId;
    if (!api || !channel || !thread) return null;
    return { channel: String(channel), thread: String(thread), key: `${channel}:${thread}` };
  }

  function logStatusFailure(error: string): void {
    if (statusFailureLogged) return;
    statusFailureLogged = true;
    if (AGENT_STATUS_ERRORS.has(error)) {
      log(
        "warn",
        "agent-status-denied",
        error,
        "enable Agent View in the Slack app manifest, reinstall the app with assistant:write, and restart the relay",
      );
    } else {
      log("warn", "agent-status-unavailable", error);
    }
  }

  async function setStatus(
    target: { channel: string; thread: string },
    status: "processing" | "active",
  ): Promise<SlackApiResult> {
    const res = await api!("agents.sessions.setStatus", {
      channel_id: target.channel,
      thread_ts: target.thread,
      status,
    });
    if (!res.ok) logStatusFailure(res.error ?? "unknown");
    return res;
  }

  function queueStatus(
    target: { key: string; channel: string; thread: string },
    status: "processing" | "active",
  ): Promise<SlackApiResult> {
    const previous = statusChains.get(target.key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => setStatus(target, status));
    statusChains.set(target.key, next);
    void next
      .finally(() => {
        if (statusChains.get(target.key) === next) statusChains.delete(target.key);
      })
      .catch(() => undefined);
    return next;
  }

  function clearRefresh(entry: StatusEntry | undefined): void {
    if (!entry?.timer) return;
    clearTimer(entry.timer);
    entry.timer = null;
  }

  function scheduleRefresh(entry: StatusEntry): void {
    if (entry.timer || !entry.jobs.size) return;
    entry.timer = setTimer(() => {
      entry.timer = null;
      if (!entry.jobs.size) return;
      void queueStatus(
        { key: `${entry.channel}:${entry.thread}`, channel: entry.channel, thread: entry.thread },
        "processing",
      )
        .catch((error) => log("warn", "agent-status-refresh", errorMessage(error)))
        .finally(() => {
          if (entry.jobs.size) scheduleRefresh(entry);
        });
    }, statusRefreshMs);
    entry.timer.unref?.();
  }

  async function postMessage(ctx: SlackContext, text: string): Promise<{ messageId: string }> {
    const target = ctx?.channel ?? defaultChannel;
    const params = { channel: target, text, ...(ctx.replyTo ? { thread_ts: ctx.replyTo } : {}) };
    const res = await sendMarkdown(api!, "chat.postMessage", params);
    if (!res.ok)
      throw deliveryError(`postMessage ${res.error ?? "failed"}`, {
        retryable: !PERMANENT_REPLY_ERRORS.has(res.error ?? ""),
        code: res.error ?? null,
      });
    if (!res.ts) throw deliveryError("postMessage returned no ts", { code: "no-ts" });
    return { messageId: res.ts };
  }

  return {
    async reply(ctx: SlackContext, text: string): Promise<{ messageId: string }> {
      if (!api) throw deliveryError("no SLACK_BOT_TOKEN", { retryable: false, code: "no-token" });
      try {
        return await postMessage(ctx, text);
      } catch (error) {
        log("warn", "postMessage", errorMessage(error));
        throw error;
      }
    },

    async edit(ctx: SlackContext, messageId: string | null, text: string): Promise<boolean> {
      if (!api || !messageId) return false;
      const res = await sendMarkdown(api, "chat.update", {
        channel: ctx?.channel ?? defaultChannel,
        ts: messageId,
        text,
      });
      if (res.ok) return true;
      log("warn", "edit", res.error ?? "");
      return false;
    },

    async onProgress(ctx: SlackContext): Promise<ProgressMark | null> {
      const target = statusTarget(ctx);
      if (!target) return null;
      const jobId = String(ctx.jobId ?? ctx.messageId ?? `job-${Date.now()}`);
      let entry = statuses.get(target.key);
      if (!entry) {
        entry = { channel: target.channel, thread: target.thread, jobs: new Set(), timer: null };
        statuses.set(target.key, entry);
      }
      entry.jobs.add(jobId);
      const res = await queueStatus(target, "processing");
      scheduleRefresh(entry);
      return res.ok ? { mode: "agent_session", messageId: target.thread, name: null } : null;
    },

    async onProgressDone(ctx: SlackContext): Promise<void> {
      const target = statusTarget(ctx);
      if (!target) return;
      const jobId = String(ctx.jobId ?? ctx.messageId ?? `job-${Date.now()}`);
      const entry = statuses.get(target.key);
      if (entry) {
        entry.jobs.delete(jobId);
        if (entry.jobs.size) return;
        clearRefresh(entry);
        statuses.delete(target.key);
        await queueStatus(target, "active");
        return;
      }
      const progress = ctx.progress as SlackProgress | null | undefined;
      if (progress?.mode === "agent_session") await queueStatus(target, "active");
    },
  };
}

export function normalizeForMatch(text: unknown): string {
  return String(text ?? "").replace(/[^\p{L}\p{N}]+/gu, "");
}

export function createReplyLocator({
  defaultChannel,
  tokenFor,
  fetchFn = fetch,
}: {
  defaultChannel: string | null;
  tokenFor: (ctx: SlackContext) => string | null;
  fetchFn?: SlackFetch;
}) {
  async function threadMessages(
    thread: string,
    oldest: number,
    channel: string | null = defaultChannel,
    token?: string,
  ): Promise<SlackMessage[]> {
    const res = await fetchFn("https://slack.com/api/conversations.replies", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: new URLSearchParams({
        channel: channel as string,
        ts: thread,
        oldest: String(oldest),
        inclusive: "true",
        limit: String(LOCATE_LIMIT),
      }).toString(),
    });
    const body = ((await res.json().catch(() => null)) ?? {
      ok: false,
      error: "unreadable-body",
    }) as SlackApiResult;
    if (!body.ok) throw new Error(`replies ${body.error ?? "unreadable-body"}`);
    return body.messages ?? [];
  }

  return async function locateReply(
    ctx: SlackContext,
    { text, since }: { text?: string; since?: number } = {},
  ): Promise<string | null> {
    const thread = ctx?.replyTo ?? ctx?.thread ?? ctx?.messageId ?? null;
    const wanted = normalizeForMatch(text);
    if (!thread || wanted.length < LOCATE_MIN_CHARS) return null;
    const token = tokenFor(ctx);
    if (!token) {
      log("warn", "locate-reply", `no bot token for ${ctx?.botId ?? "unknown"}`);
      return null;
    }
    const startedAt = Number(since);
    const oldest = Number.isFinite(startedAt)
      ? Math.max(0, Math.floor((startedAt - LOCATE_SKEW_MS) / 1000))
      : 0;
    try {
      const messages = await threadMessages(thread, oldest, ctx?.channel ?? defaultChannel, token);
      const hit = messages.find(
        (message) => message?.bot_id && normalizeForMatch(message.text) === wanted,
      );
      return hit?.ts ?? null;
    } catch (error) {
      log("warn", "locate-reply", errorMessage(error));
      return null;
    }
  };
}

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

export interface AttachmentDownload {
  kind: string;
  path: string;
  name: string | null;
  mime: string;
}

export function createAttachmentDownloader({
  config,
  defaultChannel,
  token,
  api,
  fetchFn = fetch,
}: {
  config: RelayConfig;
  defaultChannel: string | null;
  token: string | null;
  api: SlackApiFn | null;
  fetchFn?: SlackFetch;
}) {
  async function resolveFile(file: unknown): Promise<{
    key: string;
    url: string | null;
    name: string | null;
    mime: string;
    size: number;
    file?: SlackFile;
  }> {
    const base = fileOf(file);
    if (base.url) return base;
    const res = await api!("files.info", { file: base.key });
    if (!res?.ok) throw new Error(`files.info ${res?.error ?? "unknown"}`);
    return fileOf(res.file);
  }

  async function fetchBytes(url: string): Promise<{ bytes: Buffer; type: string }> {
    const res = await fetchFn(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    const type = String(res.headers?.get("content-type") ?? "")
      .split(";")[0]
      .trim();
    if (!res.ok) throw new Error(`download ${res.status}`);
    if (type === "text/html") throw new Error("download html: bot is missing files:read");
    return { bytes: Buffer.from(await res.arrayBuffer()), type };
  }

  return async function downloadAttachments(
    files: unknown[],
    channel: string | null = defaultChannel,
  ): Promise<{ saved: AttachmentDownload[]; failed: unknown[]; truncated: number }> {
    const all = Array.isArray(files) ? files.slice() : [];
    const picked = all.slice(0, MAX_ATTACHMENTS);
    const dir = uploadDirFor(config.configDir, String(channel ?? defaultChannel ?? ""));
    const saved: AttachmentDownload[] = [];
    const failed: unknown[] = [];
    for (const file of picked) {
      try {
        const item = await resolveFile(file);
        if (item.size && item.size > MAX_BYTES) throw new Error(`too-large ${item.size}`);
        const { bytes, type } = await fetchBytes(item.url as string);
        const mime = item.mime || type;
        const target = join(dir, `${item.key.slice(0, 12)}.${extFor(mime, item.name)}`);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(target, bytes, { mode: 0o600 });
        // mime rides with the attachment: the worker side decides image-ness from it
        // (and job_attachments has no mime column, so a restored attachment leans on kind).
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
  };
}

export function createSlackApi(fetchFn: SlackFetch) {
  function apiFor(token: string): SlackApiFn {
    return async (method: string, params: Record<string, unknown>): Promise<SlackApiResult> => {
      const res = await fetchFn(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(params),
      });
      const body = (await res.json().catch(() => null)) as SlackApiResult | null;
      return body ?? { ok: false, error: "unreadable-body" };
    };
  }

  function apiFormFor(token: string): SlackApiFn {
    return async (method: string, params: Record<string, unknown>): Promise<SlackApiResult> => {
      const res = await fetchFn(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body: new URLSearchParams(
          Object.entries(params ?? {}).map(([k, v]) => [k, String(v ?? "")] as [string, string]),
        ).toString(),
      });
      const body = (await res.json().catch(() => null)) as SlackApiResult | null;
      return body ?? { ok: false, error: "unreadable-body" };
    };
  }

  return { apiFor, apiFormFor };
}
