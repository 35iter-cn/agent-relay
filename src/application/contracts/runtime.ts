export type Now = () => number;
export type IsoNow = () => string;
export type AppendLog = (record: Record<string, unknown>) => void;
export type JobCallback = (job: unknown) => string;
export type JobVoidCallback = (job: unknown) => void | Promise<void>;
export type KeyCallback = (key: string) => unknown;
export type BoolCallback = (entry: unknown) => boolean;
export interface MapOps {
  mapGet(map: Map<unknown, any>, key: unknown, job?: unknown): any;
  mapHas(map: Map<unknown, any>, key: unknown, job?: unknown): boolean;
  mapSet(map: Map<unknown, any>, key: unknown, value: any, job?: unknown): any;
  mapDelete(map: Map<unknown, any>, key: unknown, job?: unknown): void;
  slotFor(key: unknown, job?: unknown): any;
}
