import type { SoulRepository } from "../../ports/souls.ts";

export class DeleteSoul {
  constructor(private readonly soulStore: SoulRepository) {}

  execute(name: string): {
    ok: boolean;
    refused?: string;
    deleted?: boolean;
    conversations?: number[];
  } {
    const soul = this.soulStore.byName(name);
    if (!soul) return { ok: false, refused: "unknown-soul" };
    const conversations = this.soulStore.conversationsUsing(soul.id).map((row) => row.id);
    this.soulStore.markSoulChanged(soul.id);
    return { ok: true, deleted: this.soulStore.delete(soul.id), conversations };
  }
}
