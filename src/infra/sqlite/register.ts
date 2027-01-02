import { asFunction, asValue, InjectionMode, type AwilixContainer } from "awilix";
import { join } from "node:path";
import type { RelayConfig } from "../config/types.ts";
import type { SqliteDb } from "../../storage.ts";
import { backupStateDb } from "./backup.ts";
import { openConfiguredDb } from "./db.ts";

export function registerStorage(container: AwilixContainer, overrideDb?: SqliteDb): void {
  container.register({
    db:
      overrideDb !== undefined
        ? asValue(overrideDb)
        : asFunction(({ config }: { config: RelayConfig }) => openConfiguredDb(config), {
            injectionMode: InjectionMode.PROXY,
          }).singleton(),
    backupState: asFunction(
      ({ db, config }: { db: SqliteDb; config: RelayConfig }) =>
        (from: string) =>
          backupStateDb(db, join(config.configDir, "backups"), from),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
  });
}
