export interface MapOps {
  mapGet<T>(map: Map<unknown, T>, key: string, job?: object | null): T | undefined;
  mapHas<T>(map: Map<unknown, T>, key: string, job?: object | null): boolean;
  mapSet<T>(map: Map<unknown, T>, key: string, value: T, job?: object | null): string;
  mapDelete<T>(map: Map<unknown, T>, key: string, job?: object | null): void;
  slotFor(key: string, job?: object | null): string;
}
