import { asClass, type AwilixContainer } from "awilix";
import { ConversationStore } from "./store.ts";
import { ConversationCatalog } from "./catalog.ts";
import { ConversationService } from "./service.ts";
import { ConversationStatus } from "./conversation-status.ts";
import { ReloadConversation } from "./reload-conversation.ts";

export function registerConversations(container: AwilixContainer): void {
  container.register({
    conversationStore: asClass(ConversationStore).singleton(),
    conversationCatalog: asClass(ConversationCatalog).singleton(),
    conversations: asClass(ConversationService).singleton(),
    conversationStatus: asClass(ConversationStatus).singleton(),
    reloadConversation: asClass(ReloadConversation).singleton(),
  });
}
