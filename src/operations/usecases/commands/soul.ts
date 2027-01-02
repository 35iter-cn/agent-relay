import type { SoulCatalog } from "../../../souls/catalog.ts";
import type { BindSoul } from "../../../souls/bind-soul.ts";
import type { DeleteSoul } from "../../../souls/delete-soul.ts";
import type { SaveSoul } from "../../../souls/save-soul.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../../model/command.ts";

function conversationIdOf(command: CommandInput): number | null {
  if (command.conversationId != null) return Number(command.conversationId);
  return null;
}

export class ListSouls implements CommandUseCase {
  readonly ops = ["soul-list"];

  constructor(private readonly soulCatalog: SoulCatalog) {}

  execute(): CommandResult {
    return { ok: true, souls: this.soulCatalog.list() };
  }
}

export class ShowSoul implements CommandUseCase {
  readonly ops = ["soul-show"];

  constructor(private readonly soulCatalog: SoulCatalog) {}

  execute(command: CommandInput): CommandResult {
    const soul = this.soulCatalog.byName(String(command.name ?? ""));
    return soul ? { ok: true, soul } : { ok: false, refused: "unknown-soul" };
  }
}

export class SetSoulCommand implements CommandUseCase {
  readonly ops = ["soul-set"];

  constructor(private readonly saveSoul: SaveSoul) {}

  execute(command: CommandInput): CommandResult {
    const outcome = this.saveSoul.execute({
      name: String(command.name ?? ""),
      content: String(command.content ?? ""),
      createdBy: command.by ?? null,
    });
    return outcome.ok ? { ...outcome, ok: true } : { ok: false, refused: outcome.refused };
  }
}

export class DeleteSoulCommand implements CommandUseCase {
  readonly ops = ["soul-delete"];

  constructor(private readonly deleteSoul: DeleteSoul) {}

  execute(command: CommandInput): CommandResult {
    const outcome = this.deleteSoul.execute(String(command.name ?? ""));
    return outcome.ok ? { ...outcome, ok: true } : { ok: false, refused: outcome.refused };
  }
}

export class LoadSoulCommand implements CommandUseCase {
  readonly ops = ["soul-load"];

  constructor(private readonly bindSoul: BindSoul) {}

  execute(command: CommandInput): CommandResult {
    const conversationId = conversationIdOf(command);
    if (conversationId == null) return { ok: false, refused: "no-conversation" };
    const name = String(command.name ?? "");
    const outcome = this.bindSoul.execute(conversationId, name);
    return outcome.ok
      ? { ok: true, conversation: conversationId, soul: name }
      : { ok: false, refused: outcome.refused };
  }
}

export class UnloadSoulCommand implements CommandUseCase {
  readonly ops = ["soul-unload"];

  constructor(private readonly bindSoul: BindSoul) {}

  execute(command: CommandInput): CommandResult {
    const conversationId = conversationIdOf(command);
    if (conversationId == null) return { ok: false, refused: "no-conversation" };
    const outcome = this.bindSoul.execute(conversationId, null);
    return outcome.ok
      ? { ok: true, conversation: conversationId, soul: null }
      : { ok: false, refused: outcome.refused };
  }
}
