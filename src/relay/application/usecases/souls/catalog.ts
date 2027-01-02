import type { SoulRecord, SoulRepository } from "../../ports/souls.ts";

export class SoulCatalog {
  constructor(private readonly soulStore: SoulRepository) {}

  list(): SoulRecord[] {
    return this.soulStore.list();
  }

  byName(name: string): SoulRecord | null {
    return this.soulStore.byName(name);
  }

  forConversation(conversationId: number): SoulRecord | null {
    return this.soulStore.forConversation(conversationId);
  }
}
