import { asFunction, asValue, InjectionMode, type AwilixContainer } from "awilix";
import type { RelayConfig } from "../infra/config/types.ts";
import type { SqliteDb } from "../infra/sqlite/types.ts";
import type { ChatPlatform } from "../shared/messaging.ts";
import type { SlackState } from "./state.ts";
import { createSlackPlatform } from "./platform.ts";
import { createSlackState } from "./state.ts";

export function registerSlack(container: AwilixContainer, override?: ChatPlatform): void {
  if (override) {
    container.register({ platform: asValue(override) });
    return;
  }
  container.register({
    slackState: asFunction(({ db }: { db: SqliteDb }) => createSlackState(db), {
      injectionMode: InjectionMode.PROXY,
    }).singleton(),
    platform: asFunction(
      ({ config, slackState }: { config: RelayConfig; slackState: SlackState }) =>
        createSlackPlatform({ config, deps: { repos: slackState } }),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
  });
}
