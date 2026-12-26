import type { UnitOfWork } from "../../application/contracts/unit-of-work.ts";
import type { SqliteDb } from "../../storage.ts";

export function createUnitOfWork(db: SqliteDb): UnitOfWork {
  return {
    run<T>(fn: () => T): T {
      return db.transaction(fn)();
    },
  };
}
