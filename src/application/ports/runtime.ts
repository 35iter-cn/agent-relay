import type { RestartRecord } from "../../domain/runtime/restart.ts";

export type { RestartRecord };

export interface RestartRepository {
  get(): RestartRecord | null;
  save(record: RestartRecord): void;
}
