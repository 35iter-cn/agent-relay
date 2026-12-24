export interface Lease {
  pid?: number | null;
  startTicks?: string | null;
}

export function isLeaseAlive(
  lease: Lease,
  { readStartTicks, probeAlive }: { readStartTicks: (pid: unknown) => string | null; probeAlive?: (pid: unknown) => boolean },
): boolean {
  if (!lease?.pid) return false;
  const ticks = readStartTicks(lease.pid);
  if (ticks == null || lease.startTicks == null) return probeAlive?.(lease.pid) ?? false;
  return ticks === lease.startTicks;
}