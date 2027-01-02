import { readFileSync } from "node:fs";
import { replyText } from "../../../domain/notices/replies.ts";
import { log } from "../../../../shared/log.ts";
import type { MediaFile, MediaResult, ReplyTarget } from "../../../../shared/messaging.ts";
import type { SlackApiResult, SlackContext } from "../types.ts";
import type { SlackStateStore } from "../../persistence/sqlite/slack-state-store.ts";
import type { SlackWorkspace } from "../workspace.ts";
import type { DeliverSlackReply } from "./deliver-slack-reply.ts";

const PERMISSION_ERRORS = new Set([
  "missing_scope",
  "not_allowed_token_type",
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

export class UploadSlackMedia {
  constructor(
    private readonly slackWorkspace: SlackWorkspace,
    private readonly slackStateStore: SlackStateStore,
    private readonly deliverSlackReply: DeliverSlackReply,
  ) {}

  private async uploadFile(
    api: (method: string, params: Record<string, unknown>) => Promise<SlackApiResult>,
    file: { path: string; name: string },
  ): Promise<string> {
    const bytes = readFileSync(file.path);
    const ticket = await api("files.getUploadURLExternal", {
      filename: file.name,
      length: String(bytes.byteLength),
    });
    if (!ticket?.ok)
      throw slackFailure(`getUploadURLExternal ${ticket?.error ?? "unknown"}`, ticket?.error);
    const put = await this.slackWorkspace.fetchFn(String(ticket.upload_url ?? ""), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
    });
    if (!put?.ok) throw new Error(`upload ${put?.status ?? "failed"}`);
    return String(ticket.file_id ?? "");
  }

  private async degrade(
    ctx: SlackContext,
    files: MediaFile[],
    reason: string,
  ): Promise<MediaResult> {
    this.slackStateStore.alertOnce("media", MEDIA_ALERT);
    log("warn", "postMedia-degrade", `files=${files.length}`, reason);
    await this.deliverSlackReply.sendText(ctx, replyText("E4001", Date.now()));
    return { messageId: null, degraded: true };
  }

  async execute(ctx: ReplyTarget, files: MediaFile[] = []): Promise<MediaResult> {
    const slackCtx = ctx as SlackContext;
    const api = this.slackWorkspace.apiFormForBot(slackCtx?.botId);
    if (!api) return this.degrade(slackCtx, files, "missing bot token");
    try {
      const ids: string[] = [];
      for (const file of files) ids.push(await this.uploadFile(api, file));
      const body: Record<string, unknown> = {
        files: JSON.stringify(ids.map((id) => ({ id }))),
        channel_id: String(slackCtx?.channel ?? this.slackWorkspace.defaultChannel ?? ""),
      };
      if (slackCtx?.replyTo) body.thread_ts = slackCtx.replyTo;
      const parsed = await api("files.completeUploadExternal", body);
      if (!parsed.ok)
        throw slackFailure(`completeUploadExternal ${parsed.error ?? "unknown"}`, parsed.error);
      return { messageId: null, degraded: false };
    } catch (error) {
      if (!PERMISSION_ERRORS.has((error as { slackError?: string })?.slackError ?? "")) throw error;
      log("warn", "postMedia", String((error as { slackError?: string })?.slackError ?? error));
      return this.degrade(slackCtx, files, "Slack authorization is missing files:write");
    }
  }
}
