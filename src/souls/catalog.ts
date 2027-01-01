import type { SoulRecord, SoulStore } from "./store.ts";

export class SoulCatalog {
  constructor(private readonly soulStore: SoulStore) {}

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
