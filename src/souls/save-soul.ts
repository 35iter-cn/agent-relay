import { validateSoulContent, validateSoulName } from "./model.ts";
import type { SoulStore } from "./store.ts";

export class SaveSoul {
  constructor(
    private readonly soulStore: SoulStore,
    private readonly now: () => number,
  ) {}

  execute(input: { name: string; content: string; createdBy?: string | null }): {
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
    const result = this.soulStore.upsert({
      name,
      content,
      createdBy: input.createdBy ?? null,
      at: this.now(),
    });
    if (result.changed) this.soulStore.markSoulChanged(result.id);
    return { ok: true, ...result };
  }
}
