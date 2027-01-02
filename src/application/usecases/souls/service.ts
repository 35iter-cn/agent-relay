import type { SoulCatalog } from "./catalog.ts";
import type { BindSoul } from "./bind-soul.ts";
import type { DeleteSoul } from "./delete-soul.ts";
import type { SaveSoul } from "./save-soul.ts";
import type { SoulRecord } from "../../ports/souls.ts";

export class SoulService {
  constructor(
    private readonly soulCatalog: SoulCatalog,
    private readonly saveSoul: SaveSoul,
    private readonly deleteSoul: DeleteSoul,
    private readonly bindSoul: BindSoul,
  ) {}

  list(): SoulRecord[] {
    return this.soulCatalog.list();
  }

  byName(name: string): SoulRecord | null {
    return this.soulCatalog.byName(name);
  }

  save(input: { name: string; content: string; createdBy?: string | null }) {
    return this.saveSoul.execute(input);
  }

  delete(name: string) {
    return this.deleteSoul.execute(name);
  }

  forConversation(conversationId: number): SoulRecord | null {
    return this.soulCatalog.forConversation(conversationId);
  }

  bind(conversationId: number, name: string | null) {
    return this.bindSoul.execute(conversationId, name);
  }
}
