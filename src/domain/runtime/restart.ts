export interface RestartRecord {
  seq: number;
  status: string;
  requestedAt: number;
  reason: string;
  waitMs: number;
  deadlineAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
  waitedMs: number;
  finishedJobs: number;
  error: string | null;
  by: string;
  cancelledAt: number | null;
  cancelledBy: string | null;
}
