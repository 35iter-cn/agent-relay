import type { JobLike, JobRecord } from "../contracts/runtime.ts";

export function identifierLine(job: JobLike | null | undefined): string {
  const loop = job?.loop;
  if (!loop?.id) return String(job?.id ?? "");
  return `${job?.id ?? ""} · ${loop.id} round ${loop.round ?? 0}`;
}

export function roundStartedAt(job: JobRecord): number {
  return job.lease?.startedAt ?? job.startedAt ?? Date.parse(job.createdAt);
}
