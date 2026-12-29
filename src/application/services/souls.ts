import type { SoulRepositoryPort } from "../contracts/persistence.ts";

export class SoulService {
  constructor(private readonly souls: SoulRepositoryPort) {}

  conversationSoulId(conversationId: number) {
    return this.souls.conversationSoulId(conversationId);
  }

  conversationsUsingSoul(soulId: number) {
    return this.souls.conversationsUsingSoul(soulId);
  }

  deleteSoul(id: number) {
    return this.souls.deleteSoul(id);
  }

  listSouls() {
    return this.souls.listSouls();
  }

  markSoulChanged(soulId: number) {
    return this.souls.markSoulChanged(soulId);
  }

  requestConversationReset(conversationId: number) {
    return this.souls.requestConversationReset(conversationId);
  }

  setConversationSoul(conversationId: number, soulId: number | null) {
    return this.souls.setConversationSoul(conversationId, soulId);
  }

  soulByName(name: string) {
    return this.souls.soulByName(name);
  }

  soulForConversation(conversationId: number) {
    return this.souls.soulForConversation(conversationId);
  }

  upsertSoul(input: { name: string; content: string; createdBy?: string | null; at?: number }) {
    return this.souls.upsertSoul(input);
  }
}
