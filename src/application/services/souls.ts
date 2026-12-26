import { Soul } from "../../domain/souls/entity.ts";
import type { SoulRepositoryPort } from "../contracts/persistence.ts";

export class SoulService {
  constructor(private readonly souls: SoulRepositoryPort) {}

  validate(name: unknown, content: unknown): string | null {
    return new Soul({ name: String(name ?? ""), content: String(content ?? "") }).validate();
  }

  list() {
    return this.souls.listSouls();
  }

  show(name: unknown) {
    return this.souls.soulByName(name);
  }

  upsert(input: { name: unknown; content: unknown; createdBy?: unknown; at?: number }) {
    const invalid = this.validate(input.name, input.content);
    if (invalid) return { invalid };
    return { saved: this.souls.upsertSoul(input) };
  }

  delete(id: unknown): boolean {
    return this.souls.deleteSoul(id);
  }

  conversationSoulId(conversationId: unknown) {
    return this.souls.conversationSoulId(conversationId);
  }

  conversationsUsingSoul(soulId: unknown) {
    return this.souls.conversationsUsingSoul(soulId);
  }

  deleteSoul(id: unknown) {
    return this.souls.deleteSoul(id);
  }

  listSouls() {
    return this.souls.listSouls();
  }

  markSoulChanged(soulId: unknown) {
    return this.souls.markSoulChanged(soulId);
  }

  requestConversationReset(conversationId: unknown) {
    return this.souls.requestConversationReset(conversationId);
  }

  setConversationSoul(conversationId: unknown, soulId: unknown) {
    return this.souls.setConversationSoul(conversationId, soulId);
  }

  soulByName(name: unknown) {
    return this.souls.soulByName(name);
  }

  soulForConversation(conversationId: unknown) {
    return this.souls.soulForConversation(conversationId);
  }

  upsertSoul(input: { name: unknown; content: unknown; createdBy?: unknown; at?: number }) {
    return this.souls.upsertSoul(input);
  }
}
