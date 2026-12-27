export interface RestartRecord {
  seq: number;
  status: string;
  requestedAt: string;
  reason: string;
  waitMs: number;
  deadlineAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  waitedMs?: number;
  finishedJobs?: number;
  error: string | null;
  by?: string;
  cancelledAt?: string | null;
  cancelledBy?: string;
}
