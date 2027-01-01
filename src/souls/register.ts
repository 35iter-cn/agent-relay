import { asClass, type AwilixContainer } from "awilix";
import { SoulStore } from "./store.ts";
import { SoulCatalog } from "./catalog.ts";
import { SaveSoul } from "./save-soul.ts";
import { DeleteSoul } from "./delete-soul.ts";
import { BindSoul } from "./bind-soul.ts";
import { SoulService } from "./service.ts";

export function registerSouls(container: AwilixContainer): void {
  container.register({
    soulStore: asClass(SoulStore).singleton(),
    soulCatalog: asClass(SoulCatalog).singleton(),
    saveSoul: asClass(SaveSoul).singleton(),
    deleteSoul: asClass(DeleteSoul).singleton(),
    bindSoul: asClass(BindSoul).singleton(),
    souls: asClass(SoulService).singleton(),
  });
}
