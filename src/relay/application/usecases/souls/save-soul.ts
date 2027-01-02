import { validateSoulContent, validateSoulName } from "../../../domain/souls/model.ts";
import type { SoulRepository } from "../../ports/souls.ts";
import { now } from "../../../../shared/clock.ts";

export class SaveSoul {
  constructor(private readonly soulStore: SoulRepository) {}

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
      at: now(),
    });
    if (result.changed) this.soulStore.markSoulChanged(result.id);
    return { ok: true, ...result };
  }
}
