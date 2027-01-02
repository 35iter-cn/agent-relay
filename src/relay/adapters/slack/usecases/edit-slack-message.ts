import { deliveryError } from "../../../domain/delivery/errors.ts";
import { log } from "../../../../shared/log.ts";
import type { ReplyTarget } from "../../../../shared/messaging.ts";
import { isPermanentSlackError } from "../model/failures.ts";
import { slackPartIssues, type SlackRenderedMessagePart } from "../model/markdown.ts";
import type { SlackContext } from "../types.ts";
import type { SlackWorkspace } from "../workspace.ts";

export class EditSlackMessage {
  constructor(private readonly slackWorkspace: SlackWorkspace) {}

  async execute(
    ctx: ReplyTarget,
    messageId: string | null,
    part: SlackRenderedMessagePart,
  ): Promise<boolean> {
    const issues = slackPartIssues(part);
    if (issues.length)
      throw deliveryError(`invalid Slack blocks: ${issues.join("; ")}`, {
        retryable: false,
        code: "invalid-blocks",
      });
    const api = this.slackWorkspace.apiForBot((ctx as SlackContext)?.botId);
    if (!api) throw deliveryError("no SLACK_BOT_TOKEN", { retryable: false, code: "no-token" });
    if (!messageId) return false;
    const res = await api("chat.update", {
      channel: (ctx as SlackContext)?.channel ?? this.slackWorkspace.defaultChannel,
      ts: messageId,
      text: part.text,
      blocks: part.blocks,
    });
    if (res.ok) return true;
    log("warn", "edit", res.error ?? "");
    throw deliveryError(`edit ${res.error ?? "failed"}`, {
      retryable: !isPermanentSlackError(res.error),
      code: res.error ?? null,
    });
  }
}
