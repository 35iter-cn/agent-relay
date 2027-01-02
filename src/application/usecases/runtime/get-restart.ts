import type { RestartRecord, RestartRepository } from "../../ports/runtime.ts";

export class GetRestart {
  constructor(private readonly restartStore: RestartRepository) {}

  execute(): RestartRecord | null {
    return this.restartStore.get();
  }
}
