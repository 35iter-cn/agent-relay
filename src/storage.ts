export type SqlValue = string | number | bigint | boolean | null | Uint8Array;
export type DbRow = Record<string, SqlValue | undefined>;

export interface DbRunResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface DbStatement {
  get(...params: SqlValue[]): DbRow | null;
  all(...params: SqlValue[]): DbRow[];
  run(...params: SqlValue[]): DbRunResult;
}

export interface SqliteDb {
  query(sql: string): DbStatement;
  prepare(sql: string): DbStatement;
  transaction<T>(fn: () => T): () => T;
  exec(sql: string): void;
}
