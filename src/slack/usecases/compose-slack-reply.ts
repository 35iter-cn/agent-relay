import { deliveryError } from "../../delivery/errors.ts";
import { sha256Hex } from "../../shared/sha256.ts";
import {
  parseSlackMarkdown,
  slackPartIssues,
  type SlackRenderedMessagePart,
} from "../model/markdown.ts";

export class ComposeSlackReply {
  parts(text: unknown): SlackRenderedMessagePart[] {
    const parts = parseSlackMarkdown(text);
    return parts.map((part) => {
      const issues = slackPartIssues(part);
      if (issues.length)
        throw deliveryError(`invalid Slack blocks: ${issues.join("; ")}`, {
          retryable: false,
          code: "invalid-blocks",
        });
      return {
        text: part.text,
        blocks: part.blocks,
        hash: sha256Hex(JSON.stringify({ text: part.text, blocks: part.blocks })).slice(0, 16),
      };
    });
  }
}
