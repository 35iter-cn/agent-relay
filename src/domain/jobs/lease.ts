import { readFileSync } from "node:fs";

export function readProcStartTicks(pid: unknown): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const afterComm = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return afterComm[19] ?? null;
  } catch {
    return null;
  }
}

export function pidExists(pid: unknown): boolean {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return (error as any)?.code === "EPERM";
  }
}

export function isLeaseAlive(lease: any, { readStartTicks = readProcStartTicks, probeAlive = pidExists }: { readStartTicks?: (pid: unknown) => string | null; probeAlive?: (pid: unknown) => boolean } = {}): boolean {
  if (!lease?.pid) return false;
  const ticks = readStartTicks(lease.pid);
  if (ticks == null || lease.startTicks == null) return probeAlive(lease.pid);
  return ticks === lease.startTicks;
}
