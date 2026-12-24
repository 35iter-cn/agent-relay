#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chunkText } from "../../infra/shared/chunk.ts";
import { deliveryError } from "../../domain/jobs/delivery.ts";
import { groupChannel } from "../../infra/config.ts";
import { ensurePrivateDir } from "../../infra/shared/fs.ts";
import { normalizeSlackMarkdown } from "../../infra/shared/markdown.ts";
import { unquoteMentions } from "./shared/mentions.ts";
import { MAX_ATTACHMENTS, MAX_BYTES, extFor, uploadDirFor, pruneUploads } from "./shared/uploads.ts";
import { createBotDirectory, createMemberCache, isMembershipEvent, listConversationMembers, listWorkspaceUsers } from "./slack-membership.ts";
import { MAX_RELAY_HOPS, MAX_WORKERS, DEFAULT_WORKER_BIN } from "../../infra/shared/limits.ts";
import { classifyMentions, routeInbound, mentionsBot, mentionedUserIds, relayHopVerdict, pruneThreadSpeak } from "./slack-route.ts";
import { createIdentityResolver } from "../../domain/threads/identity.ts";
import { replyText } from "../../domain/replies.ts";

export { routeInbound, classifyMentions, mentionsBot, mentionedUserIds, repliesToBotMessage } from "./slack-route.ts";
export { createBotDirectory, createMemberCache, isMembershipEvent, listConversationMembers, listWorkspaceUsers } from "./slack-membership.ts";

const PING_MS = 10_000;
const SERVER_PING_TIMEOUT_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;
const REFRESH_MS = 0;
const MIN_REFRESH_MS = 60_000;
const HELLO_TIMEOUT_MS = 15_000;
const HEARTBEAT_LOG_EVERY = 3;
const ALERT_COOLDOWN_MS = 30 * 60_000;
const PASSING_SUBTYPES = ["thread_broadcast", "file_share"];
const CHUNK_LIMIT = 8_000;
const DUP_EVENT_TTL_MS = 10 * 60_000;
const THREAD_RETENTION_MS = 30 * 86_400_000;
const DOWNLOAD_TIMEOUT_MS = 15_000;
export const FILES_ALERT = "relay: Slack attachment download failed — check that the app has files:read and has been reinstalled";

export const PROGRESS_EMOJI = "thinking_face";
const ROUTE_FALLBACK_ERRORS = new Set(["channel_not_found", "not_in_channel", "is_archived"]);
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
const PERMISSION_ERRORS = new Set(["missing_scope", "not_allowed_token_type", "invalid_auth", "not_authed", "account_inactive", "token_revoked"]);
const REACTION_SCOPE_ERRORS = new Set(["missing_scope", "not_allowed_token_type"]);
const ALREADY_PROGRESSED = new Set(["already_reacted"]);
const ALREADY_CLEANED = new Set(["no_reaction", "message_not_found"]);

export function decideProgressMode(error: string | null | undefined): string {
  if (!error || ALREADY_PROGRESSED.has(error)) return "reaction";
  if (PERMISSION_ERRORS.has(error)) return "denied";
  return "none";
}

export const MEDIA_ALERT = "relay: Slack attachment failed to send — check that the app has files:write and has been reinstalled";

function slackFailure(message: string, slackError: unknown): Error & { slackError: unknown } {
  return Object.assign(new Error(message), { slackError });
}

type UploaderCtx = { channel?: string; replyTo?: string };
export function createMediaUploader({ defaultChannel, token, log = () => {}, reply, fetchFn = fetch, alertOnce = () => {} }: { defaultChannel: string | null; token: string | null; log?: (...args: any[]) => void; reply: (ctx: UploaderCtx, text: string) => Promise<any>; fetchFn?: (...args: any[]) => Promise<any>; alertOnce: (kind: string, text: string) => void }) {
  async function form(method: string, body: URLSearchParams): Promise<any> {
    const res = await fetchFn(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    return res.json().catch(() => ({ ok: false, error: "unreadable-body" }));
  }

  async function uploadFile(file: { path: string; name: string }): Promise<string> {
    const bytes = readFileSync(file.path);
    const ticket = await form("files.getUploadURLExternal", new URLSearchParams({ filename: file.name, length: String(bytes.byteLength) }));
    if (!ticket?.ok) throw slackFailure(`getUploadURLExternal ${ticket?.error ?? "unknown"}`, ticket?.error);
    const put = await fetchFn(ticket.upload_url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes });
    if (!put?.ok) throw new Error(`upload ${put?.status ?? "failed"}`);
    return ticket.file_id;
  }

  async function complete(ctx: UploaderCtx, ids: string[]): Promise<any> {
    const body = new URLSearchParams({ files: JSON.stringify(ids.map((id) => ({ id }))), channel_id: (ctx?.channel ?? defaultChannel) as string });
    if (ctx?.replyTo) body.set("thread_ts", ctx.replyTo);
    const parsed = await form("files.completeUploadExternal", body);
    if (!parsed.ok) throw slackFailure(`completeUploadExternal ${parsed.error ?? "unknown"}`, parsed.error);
    return parsed;
  }

  async function degrade(ctx: UploaderCtx, files: any[], reason: string): Promise<{ messageId: null; degraded: boolean }> {
    alertOnce("media", MEDIA_ALERT);
    log("warn", "postMedia-degrade", `files=${files.length}`, reason);
    await reply(ctx, replyText("E4001", Date.now()));
    return { messageId: null, degraded: true };
  }

  return async function postMedia(ctx: UploaderCtx, files: any[]): Promise<{ messageId: null; degraded: boolean }> {
    if (!token) return degrade(ctx, files, "missing bot token");
    try {
      const ids = [];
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

const MARKDOWN_REJECTED = new Set(["msg_too_long", "invalid_arguments", "invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long"]);

export async function sendMarkdown(api: (method: string, params: any) => Promise<any>, method: string, { text, ...rest }: { text: string; [key: string]: any }, log: (...args: any[]) => void = () => {}): Promise<any> {
  const source = normalizeSlackMarkdown(unquoteMentions(text));
  const res = await api(method, { ...rest, markdown_text: source });
  if (res.ok || !MARKDOWN_REJECTED.has(res.error)) return res;
  log("warn", "markdown-rejected", method, res.error);
  return api(method, { ...rest, text: source });
}

export function createRuntime({ api, log, defaultChannel, emoji = PROGRESS_EMOJI }: { api: ((method: string, params: any) => Promise<any>) | null; log: (...args: any[]) => void; defaultChannel: string | null; emoji?: string }) {
  let effectiveEmoji = emoji;
  let fallbackLogged = false;
  let permissionLogged = false;

  async function addReaction(ctx: any, name: string): Promise<{ res: any; name: string }> {
    const target = { channel: ctx?.channel ?? defaultChannel, timestamp: ctx.messageId, name };
    const res = await api!("reactions.add", target);
    if (!res.ok && res.error === "invalid_name" && name !== PROGRESS_EMOJI) {
      if (!fallbackLogged) {
        log("warn", "emoji-fallback", name, PROGRESS_EMOJI);
        fallbackLogged = true;
      }
      effectiveEmoji = PROGRESS_EMOJI;
      return { res: await api!("reactions.add", { ...target, name: PROGRESS_EMOJI }), name: PROGRESS_EMOJI };
    }
    return { res, name };
  }

  function logDenied(error: string): void {
    if (permissionLogged) return;
    permissionLogged = true;
    if (REACTION_SCOPE_ERRORS.has(error)) {
      log("warn", "reactions-missing-scope", error, "reinstall the app with reactions:write to get progress reactions");
    } else {
      log("warn", "progress-denied", error);
    }
  }

  async function postMessage(ctx: any, text: string): Promise<{ messageId: string }> {
    const target = ctx?.channel ?? defaultChannel;
    const params = { channel: target, text, ...(ctx.replyTo ? { thread_ts: ctx.replyTo } : {}) };
    const res = await sendMarkdown(api!, "chat.postMessage", params, log);
    if (!res.ok) throw deliveryError(`postMessage ${res.error ?? "failed"}`, { retryable: !PERMANENT_REPLY_ERRORS.has(res.error), code: res.error ?? null });
    if (!res.ts) throw deliveryError("postMessage returned no ts", { code: "no-ts" });
    return { messageId: res.ts };
  }

  return {
    async reply(ctx: any, text: string) {
      if (!api) throw deliveryError("no SLACK_BOT_TOKEN", { retryable: false, code: "no-token" });
      try {
        return await postMessage(ctx, text);
      } catch (error) {
        log("warn", "postMessage", String(error instanceof Error ? error.message : error));
        throw error;
      }
    },

    async edit(ctx: any, messageId: string | null, text: string) {
      if (!api || !messageId) return false;
      const res = await sendMarkdown(api, "chat.update", { channel: ctx?.channel ?? defaultChannel, ts: messageId, text }, log);
      if (res.ok) return true;
      log("warn", "edit", res.error);
      return false;
    },

    async onProgress(ctx: any) {
      if (!api || !ctx.messageId) return null;
      const { res, name } = await addReaction(ctx, effectiveEmoji);
      const mode = decideProgressMode(res.ok ? null : res.error);
      if (mode === "reaction") return { mode: "reaction", messageId: ctx.messageId, name };
      if (mode === "denied") {
        logDenied(res.error);
        return null;
      }
      log("warn", "progress-unavailable", res.error ?? "unknown");
      return null;
    },

    async addReceipt(ctx: any) {
      if (!api || !ctx.messageId) return null;
      const { res, name } = await addReaction(ctx, effectiveEmoji);
      if (!res.ok && !ALREADY_PROGRESSED.has(res.error) && !ALREADY_CLEANED.has(res.error)) {
        if (PERMISSION_ERRORS.has(res.error)) logDenied(res.error);
        else log("warn", "receipt-add", res.error);
        return null;
      }
      // The receipt remembers where it was put: it is removed long after the inbound
      // context is gone, and the fallback channel is the default group, not this message's.
      return { messageId: ctx.messageId, name, channel: ctx?.channel ?? defaultChannel };
    },

    async removeReceipt(ctx: any) {
      const receipt = ctx.receipt;
      if (!api || !receipt?.messageId) return;
      const res = await api("reactions.remove", { channel: ctx?.channel ?? receipt.channel ?? defaultChannel, timestamp: receipt.messageId, name: receipt.name ?? effectiveEmoji });
      if (!res.ok && !ALREADY_CLEANED.has(res.error)) log("warn", "receipt-remove", res.error);
    },

    async onProgressDone(ctx: any) {
      const entry = ctx.progress;
      if (!api || !entry) return;
      if (entry.mode === "reaction") {
        const res = await api("reactions.remove", { channel: ctx?.channel ?? defaultChannel, timestamp: entry.messageId ?? ctx.messageId, name: entry.name ?? effectiveEmoji });
        if (!res.ok && !ALREADY_CLEANED.has(res.error)) log("warn", "progress-remove", res.error);
      }
    },
  };
}

export function normalizeForMatch(text: unknown): string {
  return String(text ?? "").replace(/[^\p{L}\p{N}]+/gu, "");
}

export function createReplyLocator({ defaultChannel, tokenFor, log = () => {}, fetchFn = fetch }: { defaultChannel: string | null; tokenFor: (ctx: any) => string | null; log?: (...args: any[]) => void; fetchFn?: (...args: any[]) => Promise<any> }) {
  async function threadMessages(thread: string, oldest: number, channel: string | null = defaultChannel, token?: string): Promise<any[]> {
    const res = await fetchFn("https://slack.com/api/conversations.replies", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: new URLSearchParams({
        channel: channel as string,
        ts: thread,
        oldest: String(oldest),
        inclusive: "true",
        limit: String(LOCATE_LIMIT),
      }).toString(),
    });
    const body = (await res.json().catch(() => null)) ?? { ok: false, error: "unreadable-body" };
    if (!body.ok) throw new Error(`replies ${body.error ?? "unreadable-body"}`);
    return body.messages ?? [];
  }

  return async function locateReply(ctx: any, { text, since }: { text?: string; since?: number } = {}): Promise<string | null> {
    const thread = ctx?.replyTo ?? ctx?.thread ?? ctx?.messageId ?? null;
    const wanted = normalizeForMatch(text);
    if (!thread || wanted.length < LOCATE_MIN_CHARS) return null;
    const token = tokenFor(ctx);
    if (!token) {
      log("warn", "locate-reply", `no bot token for ${ctx?.botId ?? "unknown"}`);
      return null;
    }
    const startedAt = Number(since);
    const oldest = Number.isFinite(startedAt) ? Math.max(0, Math.floor((startedAt - LOCATE_SKEW_MS) / 1000)) : 0;
    try {
      const messages = await threadMessages(thread, oldest, ctx?.channel ?? defaultChannel, token);
      const hit = messages.find((message) => message?.bot_id && normalizeForMatch(message.text) === wanted);
      return hit?.ts ?? null;
    } catch (error) {
      log("warn", "locate-reply", String(error instanceof Error ? error.message : error));
      return null;
    }
  };
}

export function stripMentions(text: unknown): string {
  return String(text ?? "").replace(/\s*<@[A-Z0-9]+>/g, "").trim();
}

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

const MESSAGE_TS = /^\d{10}\.\d+$/;
const SESSION_KEY = /^slack-(\d+)-([a-z][a-z0-9-]{0,15})$/;

/**
 * Conversation / job key → the Slack thread it belongs to.
 * A session key carries the thread's ts as digits (`slack-1796189699374739-pi`); a bare
 * message ts is already a thread root. Anything else (a loop id, a notice id) has no thread.
 */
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

export function acceptsEvent(event: any, { botUser = null, botId = null, botUsers = null, botIds = null }: { botUser?: string | null; botId?: string | null; botUsers?: Set<string> | null; botIds?: Set<string> | null } = {}) {
  if (!event) return { ok: false, why: "empty" };
  if (event.subtype && !PASSING_SUBTYPES.includes(event.subtype)) return { ok: false, why: "subtype" };

  const ours = botUsers ? new Set(botUsers) : new Set(botUser ? [botUser] : []);
  const ids = botIds ? new Set(botIds) : new Set<string>();
  const authorIsBot = Boolean((event.user && ours.has(event.user)) || (event.bot_id && ids.has(event.bot_id)));
  if (authorIsBot) {
    // A configured bot may hand a thread to another configured bot: it has to
    // name that bot and carry a real body. Self-mentions and bare bot chatter
    // stay ignored, and the hop limit lives in the adapter (it needs state).
    const self = new Set([botUser, botId].filter(Boolean));
    if (![...mentionedUserIds(event.text)].some((id) => self.has(id))) return { ok: false, why: "bot" };
    if (!stripMentions(event.text) && !event.files?.length) return { ok: false, why: "empty-text" };
    return { ok: true, thread: event.thread_ts ?? event.ts, channel: event.channel, relayed: true };
  }
  if (event.bot_id) return { ok: false, why: "bot" };
  if (!stripMentions(event.text) && !event.files?.length) return { ok: false, why: "empty-text" };
  return { ok: true, thread: event.thread_ts ?? event.ts, channel: event.channel };
}

export function fileOf(file: any): { key: string; url: string | null; name: string | null; mime: string; size: number } {
  return {
    key: String(file?.id ?? ""),
    url: file?.url_private_download ?? file?.url_private ?? null,
    name: file?.name ?? null,
    mime: String(file?.mimetype ?? "").split(";")[0].trim(),
    size: Number(file?.size ?? 0),
  };
}

export function composeText(stripped: string, parsed: { saved: any[]; failed: any[]; truncated: number }, limit: number = MAX_ATTACHMENTS): string {
  const notes = [];
  if (!stripped) notes.push(`(sent ${parsed.saved.length} attachments, no text)`);
  if (parsed.failed.length) notes.push(`(${parsed.failed.length} attachments failed to download and could not be viewed)`);
  if (parsed.truncated) notes.push(`(${parsed.truncated} more attachments were not processed; the per-message limit is ${limit})`);
  return [stripped, ...notes].filter(Boolean).join("\n");
}

export function shouldAlertFiles(parsed: { failed: any[]; saved: any[] }): boolean {
  return parsed.failed.length > 0 && parsed.saved.length === 0;
}

export function createAttachmentDownloader({ config, log, defaultChannel, token, api, fetchFn = fetch }: { config: any; log: (...args: any[]) => void; defaultChannel: string | null; token: string | null; api: ((method: string, params: any) => Promise<any>) | null; fetchFn?: (...args: any[]) => Promise<any> }) {
  async function resolveFile(file: any): Promise<{ key: string; url: string | null; name: string | null; mime: string; size: number }> {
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
    const type = String(res.headers.get("content-type") ?? "").split(";")[0].trim();
    if (!res.ok) throw new Error(`download ${res.status}`);
    if (type === "text/html") throw new Error("download html: bot is missing files:read");
    return { bytes: Buffer.from(await res.arrayBuffer()), type };
  }

  return async function downloadAttachments(files: any[], channel: string | null = defaultChannel): Promise<{ saved: any[]; failed: any[]; truncated: number }> {
    const all = Array.isArray(files) ? files.slice() : [];
    const picked = all.slice(0, MAX_ATTACHMENTS);
    const dir = uploadDirFor(config.configDir, (channel ?? defaultChannel) as string);
    const saved = [];
    const failed = [];
    for (const file of picked) {
      try {
        const item = await resolveFile(file);
        if (item.size && item.size > MAX_BYTES) throw new Error(`too-large ${item.size}`);
        const { bytes, type } = await fetchBytes(item.url as string);
        const mime = item.mime || type;
        const target = join(dir, `${item.key.slice(0, 12)}.${extFor(mime, item.name)}`);
        ensurePrivateDir(dir);
        writeFileSync(target, bytes, { mode: 0o600 });
        // mime rides with the attachment: the worker side decides image-ness from it
        // (and job_attachments has no mime column, so a restored attachment leans on kind).
        saved.push({ kind: mime.startsWith("image/") ? "image" : "file", path: target, name: item.name, mime });
      } catch (error) {
        log("error", "attachment", String(file?.id ?? ""), String(error instanceof Error ? error.message : error));
        failed.push(file);
      }
    }
    return { saved, failed, truncated: Math.max(0, all.length - picked.length) };
  };
}

export function heartbeatVerdict(state: { lastServerPingAt: number; lastPongAt: number | null }, now: number, cfg: { serverPingTimeoutMs?: number; pongTimeoutMs?: number } = {}): string | null {
  const serverPingTimeoutMs = cfg.serverPingTimeoutMs ?? SERVER_PING_TIMEOUT_MS;
  const pongTimeoutMs = cfg.pongTimeoutMs ?? PONG_TIMEOUT_MS;
  if (now - state.lastServerPingAt > serverPingTimeoutMs) return "no-server-ping";
  if (state.lastPongAt && now - state.lastPongAt > pongTimeoutMs) return "no-pong";
  return null;
}

export function refreshDelayMs(lifetimeMs: number, overrideMs: number = 0): number {
  return overrideMs || Math.max(Math.round(lifetimeMs * 0.8), MIN_REFRESH_MS);
}

export function alertAllowed(alerts: Record<string, string> | undefined | null, kind: string, now: number, cooldownMs: number = ALERT_COOLDOWN_MS): boolean {
  const last = Date.parse(alerts?.[kind] ?? "");
  return !Number.isFinite(last) || now - last > cooldownMs;
}

export function pruneThreads(threads: Record<string, any> | undefined | null, now: number = Date.now(), retentionMs: number = THREAD_RETENTION_MS): Record<string, any> {
  const kept: Record<string, any> = {};
  for (const [key, value] of Object.entries(threads ?? {})) {
    const seen = Date.parse(value?.lastMsgTs ?? "");
    if (Number.isFinite(seen) && now - seen > retentionMs) continue;
    kept[key] = value;
  }
  return kept;
}

type RelayState = { convs?: Record<string, any>; notices?: Record<string, any>; threadSpeak?: Record<string, string[]>; meta?: Record<string, any>; alerts?: Record<string, string> };
type Conn = { hello: any; why: string | null; closed: boolean; lastServerPingAt: number; lastPongAt: number | null; pingSentAt: number | null; lastRttMs: number | null; lifetimeMs: number; onHello: (() => void) | null; waitClosed: Promise<string>; settle: (why: string) => void; shutdown: (why: string) => void; beatTimer?: ReturnType<typeof setInterval>; refreshTimer?: ReturnType<typeof setTimeout> };
export function createPlatform({ config, log: baseLog, deps = {} }: { config: any; log: (...args: any[]) => void; deps?: Record<string, any> }) {
  const bots: Record<string, any> = config.bots ?? {};
  const botIds = Object.keys(bots);
  const primaryId = botIds[0] ?? null;
  const primary = primaryId ? bots[primaryId] : null;
  const defaultChannel = groupChannel(config, "").channel ?? null;
  const botUsers = new Set(Object.values(bots).map((b) => b.botUser).filter(Boolean));
  const botIdByUser = new Map(Object.entries(bots).map(([id, b]) => [b.botUser, id]));
  const log = baseLog;
  const fetchFn: (...args: any[]) => Promise<any> = deps.fetch ?? fetch;
  const identity = createIdentityResolver({ bots, configDir: config.configDir ?? null, fetchFn, log });
  const Socket = deps.WebSocket ?? WebSocket;
  const abortSignal = deps.abortSignal ?? null;
  const typing: { timer: ReturnType<typeof setTimeout> | null; cursor: number; busy: boolean; keys: Set<string> } = { timer: null, cursor: 0, busy: false, keys: new Set<string>() };
  let state: RelayState | null = null;
  let coreRef: { save: () => void; state?: any } | null = null;
  const seenEvents = new Map<string, number>();

  function botOf(botId: string): any {
    return bots[botId] ?? primary;
  }

  function splitLabel(label: unknown, fallbackId: unknown): { username: string; userId: string } {
    const text = String(label ?? "");
    const cut = text.lastIndexOf(":");
    if (cut > 0) return { username: text.slice(0, cut), userId: text.slice(cut + 1) };
    return { username: text || "unknown", userId: String(fallbackId ?? "") };
  }

  function botIdOf(ctxOrKey: any): string | null {
    if (ctxOrKey && typeof ctxOrKey === "object") {
      if (ctxOrKey.botId) return ctxOrKey.botId;
      const parsed = parseSessionKey(ctxOrKey.key ?? ctxOrKey.boundKey);
      if (parsed) return parsed.botId;
    } else if (typeof ctxOrKey === "string") {
      const parsed = parseSessionKey(ctxOrKey);
      if (parsed) return parsed.botId;
    }
    return primaryId;
  }

  function apiFor(token: string) {
    return async (method: string, params: any): Promise<any> => {
      const res = await fetchFn(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(params),
      });
      const body = await res.json().catch(() => null);
      return body ?? { ok: false, error: "unreadable-body" };
    };
  }

  // Some Web API methods (conversations.members) reject a JSON body with
  // `invalid_arguments: missing required field: channel`; form encoding is the
  // contract there, so those calls get their own client.
  function apiFormFor(token: string) {
    return async (method: string, params: any): Promise<any> => {
      const res = await fetchFn(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: new URLSearchParams(params ?? {}).toString(),
      });
      const body = await res.json().catch(() => null);
      return body ?? { ok: false, error: "unreadable-body" };
    };
  }

  const botDirectory = deps.botDirectory ?? createBotDirectory({
    listUsers: async () => {
      const token = primary?.botToken ?? Object.values(bots)[0]?.botToken;
      if (!token) throw new Error("no bot token for users.list");
      return listWorkspaceUsers(apiFormFor(token));
    },
    log,
  });

  const membership = createMemberCache({
    bots,
    directory: botDirectory,
    listMembers: async (channel) => {
      const token = primary?.botToken ?? Object.values(bots)[0]?.botToken;
      if (!token) throw new Error("no bot token for conversations.members");
      return listConversationMembers(apiFormFor(token), channel);
    },
    log,
  });

  const speakerIdForBot = (botId: string): string => bots[botId]?.botUser ?? botId;
  const normalizeSpeakerId = (value: unknown): string => {
    const id = String(value ?? "").trim();
    if (!id) return "";
    return bots[id] ? speakerIdForBot(id) : id;
  };

  /** Exclusive speaker bot user ids for a Slack thread (`thread_ts` / root ts). */
  function threadSpeakers(thread: string): Set<string> {
    const listed = state?.threadSpeak?.[thread];
    if (Array.isArray(listed) && listed.length) {
      return new Set(listed.map(normalizeSpeakerId).filter(Boolean));
    }
    const notice = Object.values(state?.notices ?? {}).find(
      (item) => item?.botId && String(item.messageId ?? "") === String(thread),
    );
    if (notice) return bots[notice.botId] ? new Set([speakerIdForBot(notice.botId)]) : new Set();
    const owners = botIds.filter((id) => state?.convs?.[sessionFor(thread, id)]);
    return owners.length === 1 ? new Set([speakerIdForBot(owners[0])]) : new Set();
  }

  function setThreadSpeakers(thread: string, ids: string[]): void {
    if (!state || !thread) return;
    const next = [...new Set(ids.map(normalizeSpeakerId).filter(Boolean))];
    if (!next.length) return;
    if (!state.threadSpeak) state.threadSpeak = {};
    state.threadSpeak[thread] = next;
    coreRef?.save?.();
  }

  /**
   * Bot-to-bot handoffs allowed in one thread before a person speaks again.
   * Both bot sockets see the same event in this process, so one `ts` counts once.
   */
  function relayHopAllowed(thread: string, ts: string): { allowed: boolean; firstBlock: boolean } {
    if (!state || !thread || !ts) return { allowed: true, firstBlock: false };
    state.meta = state.meta ?? {};
    const hops = (state.meta.threadRelayHops = state.meta.threadRelayHops ?? {});
    const max = MAX_RELAY_HOPS;
    const verdict = relayHopVerdict(hops[thread], { ts, max });
    if (verdict.next !== hops[thread]) {
      hops[thread] = verdict.next;
      coreRef?.save?.();
    }
    return { allowed: verdict.allowed, firstBlock: verdict.firstBlock };
  }

  function resetRelayHops(thread: string): void {
    if (!state?.meta?.threadRelayHops || !thread) return;
    if (!(thread in state.meta.threadRelayHops)) return;
    delete state.meta.threadRelayHops[thread];
    coreRef?.save?.();
  }

  const crossHostNoticeMemory: Record<string, number> = {};

  function crossHostNotices(): Record<string, number> {
    if (!state) return crossHostNoticeMemory;
    if (!state.meta) state.meta = {};
    if (!state.meta.crossHostNotices) state.meta.crossHostNotices = {};
    return state.meta.crossHostNotices;
  }

  function clearCrossHostNotices(thread: string | null): void {
    if (!thread) return;
    const notices = state?.meta?.crossHostNotices;
    if (!notices || !(thread in notices)) return;
    delete notices[thread];
    coreRef?.save?.();
  }

  async function notifyCrossHostHandoff(ctx: any, text: string, sent: any): Promise<void> {
    const mentioned = [...mentionedUserIds(text)];
    if (!mentioned.length) return;
    await botDirectory.ensure();
    if (!botDirectory.known()) return;
    const foreign = mentioned.filter((id) => {
      if (botIds.some((botId) => bots[botId]?.botUser === id || bots[botId]?.botId === id)) return false;
      return botDirectory.isBot(id) || /^B[A-Z0-9]+$/.test(id);
    });
    if (!foreign.length) return;
    const thread = ctx?.replyTo ?? ctx?.thread ?? sent?.messageId ?? ctx?.messageId ?? null;
    const channel = ctx?.channel ?? defaultChannel;
    if (!channel) return;
    const notices = crossHostNotices();
    const key = String(thread ?? channel);
    if (notices[key]) return;
    notices[key] = Date.now();
    coreRef?.save?.();
    log("warn", "cross-host-handoff", String(thread ?? ""), foreign.join(","));
    try {
      await runtimeFor(ctx).reply({ ...ctx, channel, replyTo: thread }, replyText("N5001", Date.now()));
    } catch (error) {
      log("warn", "cross-host-handoff-notice", String(error instanceof Error ? error.message : error));
    }
  }

  /** Tell the thread once that the bots stopped talking to each other. */
  async function postHopNotice(botId: string, channel: string, thread: string, ts: string): Promise<void> {
    const max = MAX_RELAY_HOPS;
    try {
      await runtimeFor({ botId }).reply(
        { channel, replyTo: thread, messageId: ts },
        `(auto-handoff has run ${max} times in a row; stopping here — one user message resumes it.)`,
      );
    } catch (error) {
      log("warn", "relay-hop-notice", String(error instanceof Error ? error.message : error));
    }
  }

  /**
   * Slack can deliver the same Socket Mode event twice (a retry, or two
   * overlapping connections during a refresh). Drop the second copy before
   * routing so the hop budget and the journal see one message once. The key is
   * per bot: an event delivered to two bots is two legitimate deliveries.
   */
  function firstDelivery(event: any, botId: string): boolean {
    const key = `${botId}:${event?.event_id ?? `${event?.channel ?? ""}:${event?.ts ?? ""}:${event?.subtype ?? "message"}`}`;
    const at = Date.now();
    const held = seenEvents.get(key);
    if (held !== undefined && at - held < DUP_EVENT_TTL_MS) return false;
    seenEvents.set(key, at);
    if (seenEvents.size > 1_000) {
      for (const [id, stamp] of seenEvents) if (at - stamp >= DUP_EVENT_TTL_MS) seenEvents.delete(id);
    }
    return true;
  }

  async function resolveSlackBotIds(): Promise<void> {
    for (const id of botIds) {
      const bot = bots[id];
      if (!bot?.botToken || (bot.botId && bot.workspace)) continue;
      try {
        const body = await apiFor(bot.botToken)("auth.test", {});
        if (body?.ok && body.bot_id) {
          bot.botId = String(body.bot_id);
          // The same call answers "which workspace am I in": the prompt names it so a
          // round never mistakes another workspace's channels for its own.
          bot.workspace = String(body.team ?? "");
          bot.teamId = String(body.team_id ?? "");
          bot.workspaceUrl = String(body.url ?? "");
          log("info", "bot-id", id, bot.botId);
        } else {
          log("warn", "bot-id", id, body?.error ?? "no-bot_id");
        }
      } catch (error) {
        log("warn", "bot-id", id, String(error instanceof Error ? error.message : error));
      }
    }
  }

  function alertOnce(kind: string, text: string): void {
    const now = Date.now();
    if (!state) return;
    if (!alertAllowed(state.alerts, kind, now)) return log("info", "alert-suppressed", kind);
    (state.alerts ??= {})[kind] = new Date(now).toISOString();
    coreRef?.save();
    log("warn", "alert", kind, text);
  }

  async function openSocket(appToken: string): Promise<string> {
    const res = await fetchFn("https://slack.com/api/apps.connections.open", {
      method: "POST",
      headers: { Authorization: `Bearer ${appToken}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: "",
    });
    const body = await res.json();
    if (!body.ok) throw new Error(`connections.open ${body.error}`);
    return body.url;
  }

  function newConnection(url: string, onEvent: (event: any) => void): Conn {
    const ws = new Socket(url);
    const conn: Conn = {
      hello: null,
      why: null,
      closed: false,
      lastServerPingAt: Date.now(),
      lastPongAt: null,
      pingSentAt: null,
      lastRttMs: null,
      lifetimeMs: 0,
      onHello: null,
      waitClosed: Promise.resolve(""),
      settle: () => {},
      shutdown: () => {},
    };
    conn.waitClosed = new Promise<string>((resolve) => (conn.settle = (why) => (conn.why = conn.why ?? why, resolve(conn.why ?? why))));

    const stale = (reason: string): void => {
      if (conn.why) return;
      conn.why = `stale:${reason}`;
      log("warn", "ping-timeout", reason);
      try {
        ws.terminate();
      } catch {
        try {
          ws.close();
        } catch {}
      }
    };

    conn.shutdown = (why: string): void => {
      conn.why = conn.why ?? why;
      clearInterval(conn.beatTimer);
      clearTimeout(conn.refreshTimer);
      try {
        ws.close();
      } catch {}
      setTimeout(() => {
        if (conn.closed) return;
        log("warn", "close-timeout", why);
        try {
          ws.terminate();
        } catch {}
      }, 5_000).unref();
    };

    let beats = 0;
    conn.beatTimer = setInterval(() => {
      const now = Date.now();
      const verdict = heartbeatVerdict(conn, now);
      if (verdict) return stale(verdict);
      beats += 1;
      if (beats % HEARTBEAT_LOG_EVERY === 0) log("heartbeat", `rtt=${conn.lastRttMs ?? "-"}ms`, `server-ping-age=${now - conn.lastServerPingAt}ms`);
      try {
        conn.pingSentAt = now;
        ws.ping();
      } catch (error) {
        log("warn", "ping", String(error));
        stale("ping-failed");
      }
    }, PING_MS);

    ws.addEventListener("open", () => (conn.lastServerPingAt = Date.now()));
    ws.addEventListener("ping", () => (conn.lastServerPingAt = Date.now()));
    ws.addEventListener("pong", () => {
      conn.lastPongAt = Date.now();
      if (conn.pingSentAt) conn.lastRttMs = conn.lastPongAt - conn.pingSentAt;
    });

    ws.addEventListener("message", (frame: any) => {
      let envelope;
      try {
        envelope = JSON.parse(frame.data);
      } catch (error) {
        return log("warn", "frame", String(error));
      }
      if (envelope.envelope_id) ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      if (envelope.type === "hello") {
        conn.hello = envelope;
        conn.lastServerPingAt = Date.now();
        conn.lifetimeMs = Number(envelope.debug_info?.approximate_connection_time ?? 0) * 1_000;
        const refreshIn = refreshDelayMs(conn.lifetimeMs, REFRESH_MS);
        log("info", "hello", `${envelope.num_connections ?? 1} conn`, `lifetime=${Math.round(conn.lifetimeMs / 1_000)}s`, `refresh=${Math.round(refreshIn / 1_000)}s`);
        conn.refreshTimer = setTimeout(() => conn.shutdown("refresh"), refreshIn);
        conn.onHello?.();
        return;
      }
      if (envelope.type === "disconnect") {
        const reason = envelope.reason ?? "";
        conn.why = `disconnect:${reason}`;
        log("warn", "disconnect", reason);
        if (reason === "link_disabled") alertOnce("link_disabled", "relay: the Slack side disabled Socket Mode (link_disabled); events are not coming through until someone re-enables it manually");
        try {
          ws.close();
        } catch {}
        return;
      }
      if (envelope.type !== "events_api") return log("ignore", "envelope", envelope.type ?? "");
      onEvent(envelope.payload?.event);
    });

    ws.addEventListener("error", (event: any) => log("warn", "ws-error", String(event?.message ?? event)));
    ws.addEventListener("close", () => {
      conn.closed = true;
      clearInterval(conn.beatTimer);
      clearTimeout(conn.refreshTimer);
      conn.settle(conn.why ?? "closed");
    });

    return conn;
  }

  function connect(url: string, onEvent: (event: any) => void): Promise<Conn> {
    const conn = newConnection(url, onEvent);
    return new Promise<Conn>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.shutdown("hello-timeout");
        reject(new Error("hello timeout"));
      }, HELLO_TIMEOUT_MS);
      conn.onHello = () => {
        clearTimeout(timer);
        resolve(conn);
      };
      conn.waitClosed.then((why) => {
        clearTimeout(timer);
        reject(new Error(`closed before hello: ${why}`));
      });
    });
  }

  const runtimes = new Map<string, ReturnType<typeof createRuntime>>();
  const mediaUploaders = new Map<string, ReturnType<typeof createMediaUploader>>();
  for (const id of botIds) {
    const bot = bots[id];
    runtimes.set(id, createRuntime({
      api: bot.botToken ? apiFor(bot.botToken) : null,
      log,
      defaultChannel,
      emoji: bot.icon ?? PROGRESS_EMOJI,
    }));
    mediaUploaders.set(id, createMediaUploader({
      defaultChannel,
      token: bot.botToken ?? null,
      log,
      reply: (ctx, text) => runtimeFor(ctx).reply(ctx, text),
      alertOnce,
      fetchFn,
    }));
  }
  function runtimeFor(ctx: any): ReturnType<typeof createRuntime> {
    const id = botIdOf(ctx);
    return (runtimes.get(id as string) ?? runtimes.get(primaryId as string))!;
  }
  function postMedia(ctx: any, files: any[]): Promise<{ messageId: null; degraded: boolean }> {
    const id = botIdOf(ctx);
    const upload = (mediaUploaders.get(id as string) ?? mediaUploaders.get(primaryId as string))!;
    return upload(ctx, files);
  }

  function downloadAttachmentsFor(botId: string): ReturnType<typeof createAttachmentDownloader> {
    const bot = botOf(botId);
    return createAttachmentDownloader({
      config,
      log,
      defaultChannel,
      token: bot?.botToken ?? null,
      api: bot?.botToken ? apiFor(bot.botToken) : null,
      fetchFn,
    });
  }

  const adapter = {
    name: "slack",
    surface: "this thread",
    chunkLimit: CHUNK_LIMIT,
    maxWorkers: MAX_WORKERS,
    piBin: primary?.agent ?? DEFAULT_WORKER_BIN,
    bots,
    sessionFor,

    selfContext: (key: string) => ({
      channel: state?.convs?.[key]?.channel ?? defaultChannel,
      thread: resolveThread(key),
      replyTo: resolveThread(key),
      boundKey: key,
      botId: botIdOf(key),
    }),
    resolveThread,
    workspaceFor: (botId: string) => {
      const bot = botOf(botId ?? primaryId);
      if (!bot?.workspace) return "";
      return bot.teamId ? `${bot.workspace} (${bot.teamId})` : bot.workspace;
    },

    identityFor: (botId: string) => {
      const bot = botOf(botId);
      return bot?.botUser ? `${botId}:${bot.botUser}` : null;
    },

    async start({ onMessage, onReady, core }: { onMessage: (msg: any) => Promise<void>; onReady?: () => void; core: any }) {
      coreRef = core;
      state = core.state;
      if (config.configProblem) {
        log("error", config.configProblem.split(":")[0], config.configFile, config.configProblem);
        process.exit(1);
      }
      if (!botIds.length || !primary?.appToken || !primary?.botToken || !defaultChannel) {
        log("error", "missing-config", config.configFile, !botIds.length ? "bots" : !primary?.appToken ? "bots[0].appToken" : !primary?.botToken ? "bots[0].botToken" : "groups[0].channel");
        process.exit(1);
      }
      const handle = async (event: any, botId: string): Promise<void> => {
        if (isMembershipEvent(event)) {
          membership.apply(event);
          return;
        }
        if (!firstDelivery(event, botId)) return log("ignore", "duplicate-event", event?.ts ?? "", botId);
        const bot = botOf(botId);
        const allBotIds = new Set(Object.values(bots).map((item) => item?.botId).filter(Boolean));
        const verdict = acceptsEvent(event, { botUser: bot?.botUser, botId: bot?.botId, botUsers, botIds: allBotIds });
        if (!verdict.ok) return log("ignore", verdict.why, event?.ts ?? "", botId);
        if (!verdict.relayed) resetRelayHops(verdict.thread);
        const isIm = event.channel_type === "im";
        let roster: { local: Set<string>; other: Set<string>; status: "ok" | "unknown" };
        if (isIm) {
          roster = { local: new Set<string>([botId]), other: new Set<string>(), status: "ok" };
        } else {
          await botDirectory.ensure();
          roster = (await membership.rosterOrRefresh(verdict.channel))!;
        }
        const directoryKnown = isIm ? true : botDirectory.known();
        const mentions = isIm
          ? { mentioned: [...mentionedUserIds(event.text)], local: botIds.filter((id) => mentionsBot(event, bots[id])), foreign: [], other: [] }
          : classifyMentions(event, { bots, isBot: (id) => botDirectory.isBot(id), directoryKnown });
        if (!verdict.relayed) {
          clearCrossHostNotices(verdict.thread);
          const speakers = [];
          for (const id of mentions.local) {
            if (roster.local.has(id)) speakers.push(speakerIdForBot(id));
          }
          for (const id of mentions.foreign) {
            if (!directoryKnown || roster.other.has(id)) speakers.push(id);
          }
          if (speakers.length) setThreadSpeakers(verdict.thread, speakers);
        }
        const targets = routeInbound(event, {
          bots,
          members: roster.local,
          relayed: Boolean(verdict.relayed),
          otherBotsPresent: roster.other.size > 0,
          rosterKnown: roster.status === "ok" && directoryKnown,
          foreignMention: mentions.foreign.length > 0,
          threadOwner: (thread, id) => threadSpeakers(thread).has(speakerIdForBot(id)),
        });
        if (!targets.some((target) => target.botId === botId)) {
          return log("ignore", "route", event?.ts ?? "", botId);
        }
        const thread = verdict.thread;
        const mentioned = botIds.filter((id) => roster.local.has(id) && mentionsBot(event, bots[id]));
        if (verdict.relayed) {
          const hop = relayHopAllowed(thread, event.ts);
          if (!hop.allowed) {
            if (hop.firstBlock) await postHopNotice(botId, verdict.channel, thread, event.ts);
            return log("ignore", "relay-hop", event?.ts ?? "", botId);
          }
          if (mentioned.length) setThreadSpeakers(thread, mentioned.map(speakerIdForBot));
        }
        const key = sessionFor(thread, botId);
        const downloadAttachments = downloadAttachmentsFor(botId);
        const parsed = event.files?.length ? await downloadAttachments(event.files, verdict.channel) : { saved: [], failed: [], truncated: 0 };
        const text = composeText(event.text ?? "", parsed);
        if (shouldAlertFiles(parsed)) alertOnce("files", FILES_ALERT);
        const authorBotId = botIdByUser.get(event.user) ?? null;
        const authorType = authorBotId ? "bot" : "human";
        const authorUsername = authorBotId
          ? authorBotId
          : splitLabel(await identity.for(event.user, { botToken: bot?.botToken }), event.user).username;
        await onMessage({
          key,
          session: key,
          botId,
          dedupeId: `${botId}:${event.ts}`,
          messageId: event.ts,
          authorId: event.user,
          authorBotId,
          authorUsername,
          authorType,
          relayed: Boolean(verdict.relayed),
          mentioned,
          text,
          channel: verdict.channel,
          rootText: text,
          replyTo: thread,
          replyIds: [thread, event.thread_ts].filter(Boolean),
          attachments: parsed.saved,
        });
      };

      log("info", "start", `channel=${defaultChannel}`, `bots=${botIds.join(",")}`, `state=${config.stateFile()}`);
      await resolveSlackBotIds();
      try {
        pruneUploads(config.uploadsDir);
      } catch (error) {
        log("warn", "prune", String(error instanceof Error ? error.message : error));
      }
      setInterval(() => {
        if (!state) return;
        const pruned = pruneThreads(state.convs);
        const dropped = Object.keys(state.convs ?? {}).length - Object.keys(pruned).length;
        const speakBefore = Object.keys(state.threadSpeak ?? {}).length;
        const speak = pruneThreadSpeak(state.threadSpeak, Date.now(), THREAD_RETENTION_MS);
        const speakDropped = speakBefore - Object.keys(speak).length;
        if (dropped > 0 || speakDropped > 0) {
          state.convs = pruned;
          state.threadSpeak = speak;
          core.save();
          log("info", "convs-pruned", `dropped=${dropped}`, `threadSpeak=${speakDropped}`);
        }
      }, 86_400_000).unref();

      let readyAnnounced = false;
      const announceReady = (): void => {
        if (readyAnnounced) return;
        readyAnnounced = true;
        onReady?.();
      };

      async function runBotSocket(botId: string): Promise<void> {
        const bot = bots[botId];
        let backoff = 1_000;
        let conn = null;
        let authAlerts = 0;
        for (;;) {
          if (abortSignal?.aborted) {
            conn?.shutdown("aborted");
            return;
          }
          if (!conn) {
            try {
              conn = await connect(await openSocket(bot.appToken), (event) => {
                handle(event, botId).catch((error) => log("error", "handle", botId, String(error)));
              });
              log("info", "socket-hello", botId);
              announceReady();
            } catch (error) {
              if (abortSignal?.aborted) return;
              log("error", "connect", botId, String(error));
              const authFailure = String(error).includes("invalid_auth") || String(error).includes("not_authed");
              authAlerts = authFailure ? authAlerts + 1 : 0;
              if (authFailure && authAlerts >= 3) alertOnce("auth", `relay: bot ${botId} cannot receive Slack events; app token authentication failed (${error})`);
              await new Promise((resolve) => setTimeout(resolve, backoff));
              backoff = Math.min(backoff * 2, 60_000);
              continue;
            }
            backoff = 1_000;
            authAlerts = 0;
          }

          const why = await Promise.race([
            conn.waitClosed,
            abortSignal
              ? new Promise<string>((resolve) => {
                  if (abortSignal.aborted) return resolve("aborted");
                  abortSignal.addEventListener("abort", () => resolve("aborted"), { once: true });
                })
              : new Promise<string>(() => {}),
          ]);
          if (why === "aborted" || abortSignal?.aborted) {
            conn?.shutdown("aborted");
            return;
          }
          log("warn", "connection-lost", botId, why);
          if (why.startsWith("stale:")) alertOnce("stale", `relay: bot ${botId}'s connection to Slack dropped (${why.slice(6)}); reconnecting automatically`);

          if (why === "refresh") {
            try {
              const next = await connect(await openSocket(bot.appToken), (event) => {
                handle(event, botId).catch((error) => log("error", "handle", botId, String(error)));
              });
              const old = conn;
              conn = next;
              old.shutdown("rotated");
              log("info", "rotated", botId, "refresh");
            } catch (error) {
              log("error", "rotate", botId, String(error));
              conn.shutdown("rotate-failed");
              conn = null;
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
            continue;
          }

          conn = null;
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }

      await Promise.all(botIds.map((id) => runBotSocket(id)));
    },

    async reply(ctx: any, text: string) {
      const sent = await runtimeFor(ctx).reply(ctx, text);
      await notifyCrossHostHandoff(ctx, text, sent);
      return sent;
    },

    postMedia,

    locateReply: createReplyLocator({ defaultChannel, tokenFor: (ctx) => botOf(ctx?.botId)?.botToken ?? null, log }),

    async edit(ctx: any, messageId: string | null, text: string) {
      return runtimeFor(ctx).edit(ctx, messageId, text);
    },

    async onProgress(ctx: any) {
      return runtimeFor(ctx).onProgress(ctx);
    },

    async addReceipt(ctx: any) {
      const id = botIdOf(ctx);
      const receipt = await runtimeFor(ctx).addReceipt(ctx);
      return receipt ? { ...receipt, botId: id } : receipt;
    },

    async removeReceipt(ctx: any) {
      return runtimeFor(ctx).removeReceipt(ctx);
    },

    async onProgressDone(ctx: any) {
      return runtimeFor(ctx).onProgressDone(ctx);
    },

    prune() {
      return pruneUploads(config.uploadsDir);
    },

    async postNotice(text: string, { channel = null, group = "", botId = primaryId, thread = null }: { channel?: string | null; group?: string; botId?: string | null; thread?: string | null } = {}) {
      const bot = botOf(botId ?? primaryId);
      if (!bot?.botToken) throw new Error("postNotice: bots[].botToken missing");
      const explicit = String(channel ?? "").trim();
      const target = (explicit ? null : groupChannel(config, group)) as { channel: string | null; group: string | null; refused?: string; unmapped?: string } | null;
      if (target?.refused) throw new Error(`postNotice ${target.refused}`);
      if (target?.unmapped) log("warn", "notice-group", `${target.unmapped} → ${target.group}`);
      const api = apiFor(bot.botToken);
      const owner = botId ?? primaryId;
      const replyTo = String(thread ?? "").trim() || null;
      const send = async (channel: string): Promise<{ messageId: string | null; channel: string }> => {
        let last: string | null = null;
        for (const part of chunkText(text, CHUNK_LIMIT)) {
          const res = await sendMarkdown(api, "chat.postMessage", { channel, text: part, ...(replyTo ? { thread_ts: replyTo } : {}) }, log);
          if (!res.ok) {
            const error = Object.assign(new Error(`postNotice ${res.error}`), { slackError: res.error });
            throw error;
          }
          // A notice posted as a channel root belongs to the bot that posted it:
          // a bare reply in its thread is a reply to that bot, not a broadcast.
          // A notice inside an existing thread is an ordinary message and does
          // not take the thread over.
          if (owner && res.ts && !replyTo) setThreadSpeakers(String(res.ts), [owner]);
          last = res.ts ?? last;
        }
        return { messageId: last, channel };
      };
      // An explicit channel is the sender's answer: never reroute it to a group.
      if (explicit) return send(explicit);
      try {
        return await send(target!.channel as string);
      } catch (error) {
        if (!ROUTE_FALLBACK_ERRORS.has((error as { slackError?: string })?.slackError ?? "") || !defaultChannel || target!.channel === defaultChannel) throw error;
        log("warn", "notice-group-fallback", String((error as { slackError?: string })?.slackError), `${target!.channel} → ${defaultChannel}`);
        return send(defaultChannel);
      }
    },
  };

  return adapter;
}
