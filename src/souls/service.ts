import { SoulStore, type SoulRecord } from "./store.ts";
import { validateSoulContent, validateSoulName } from "./model.ts";

export class SoulService {
  constructor(
    private readonly store: SoulStore,
    private readonly now: () => number,
  ) {}

  list(): SoulRecord[] {
    return this.store.list();
  }

  byName(name: string): SoulRecord | null {
    return this.store.byName(name);
  }

  save(input: { name: string; content: string; createdBy?: string | null }): {
    ok: boolean;
    refused?: string;
    id?: number;
    created?: boolean;
    changed?: boolean;
  } {
    const name = String(input.name ?? "").trim();
    const content = String(input.content ?? "");
    const invalid = validateSoulName(name) ?? validateSoulContent(content);
    if (invalid) return { ok: false, refused: invalid };
    const result = this.store.upsert({
      name,
      content,
      createdBy: input.createdBy ?? null,
      at: this.now(),
    });
    if (result.changed) this.store.markSoulChanged(result.id);
    return { ok: true, ...result };
  }

  delete(name: string): {
    ok: boolean;
    refused?: string;
    deleted?: boolean;
    conversations?: number[];
  } {
    const soul = this.store.byName(name);
    if (!soul) return { ok: false, refused: "unknown-soul" };
    const conversations = this.store.conversationsUsing(soul.id).map((row) => row.id);
    this.store.markSoulChanged(soul.id);
    return { ok: true, deleted: this.store.delete(soul.id), conversations };
  }

  forConversation(conversationId: number): SoulRecord | null {
    return this.store.forConversation(conversationId);
  }

  bind(conversationId: number, name: string | null): { ok: boolean; refused?: string } {
    if (name == null || name === "") {
      this.store.bindConversation(conversationId, null);
      return { ok: true };
    }
    const soul = this.store.byName(name);
    if (!soul) return { ok: false, refused: "unknown-soul" };
    this.store.bindConversation(conversationId, soul.id);
    return { ok: true };
  }
}
