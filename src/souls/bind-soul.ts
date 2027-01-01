import type { SoulStore } from "./store.ts";

export class BindSoul {
  constructor(private readonly soulStore: SoulStore) {}

  execute(conversationId: number, name: string | null): { ok: boolean; refused?: string } {
    if (name == null || name === "") {
      this.soulStore.bindConversation(conversationId, null);
      return { ok: true };
    }
    const soul = this.soulStore.byName(name);
    if (!soul) return { ok: false, refused: "unknown-soul" };
    this.soulStore.bindConversation(conversationId, soul.id);
    return { ok: true };
  }
}
