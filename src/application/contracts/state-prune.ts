export interface StatePrunePort {
  pruneOldFiles(dir: string, retentionMs: number, nowMs?: number): string[];
}
