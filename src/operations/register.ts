import { asClass, type AwilixContainer } from "awilix";
import { RestartStore, RestartService } from "./restart.ts";
import { Recovery } from "./recovery.ts";
import { CommandService } from "./commands.ts";
import { PruneFiles } from "./prune.ts";

export function registerOperations(container: AwilixContainer): void {
  container.register({
    restartStore: asClass(RestartStore).singleton(),
    restart: asClass(RestartService).singleton(),
    recovery: asClass(Recovery).singleton(),
    commands: asClass(CommandService).singleton(),
    pruneFiles: asClass(PruneFiles).singleton(),
  });
}
