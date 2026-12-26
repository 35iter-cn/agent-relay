export interface UnitOfWork {
  run<T>(fn: () => T): T;
}
