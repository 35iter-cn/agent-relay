export interface StatePrunePort {
  pruneOldFiles(dir: string, retentionMs: number, nowMs?: number): string[];
  pruneHistory(
    dir: string,
    nowMs?: number,
    options?: { retentionMs?: number; maxRounds?: number },
  ): number;
  pruneStateDb(nowMs?: number, options?: { jobRetentionMs?: number; maxJobs?: number }): number;
}
