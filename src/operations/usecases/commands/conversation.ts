import type { ConversationStatus } from "../../../conversations/conversation-status.ts";
import type { ReloadConversation } from "../../../conversations/reload-conversation.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../../model/command.ts";

function conversationIdOf(command: CommandInput): number | null {
  if (command.conversationId != null) return Number(command.conversationId);
  return null;
}

export class ShowConversationStatus implements CommandUseCase {
  readonly ops = ["conversation-status"];

  constructor(private readonly conversationStatus: ConversationStatus) {}

  execute(command: CommandInput): CommandResult {
    const conversationId = conversationIdOf(command);
    if (conversationId == null) return { ok: false, refused: "no-conversation" };
    return this.conversationStatus.execute(conversationId) as CommandResult;
  }
}

export class ReloadConversationCommand implements CommandUseCase {
  readonly ops = ["conversation-reload"];

  constructor(private readonly reloadConversation: ReloadConversation) {}

  execute(command: CommandInput): CommandResult {
    const conversationId = conversationIdOf(command);
    if (conversationId == null) return { ok: false, refused: "no-conversation" };
    return this.reloadConversation.execute(conversationId) as CommandResult;
  }
}
