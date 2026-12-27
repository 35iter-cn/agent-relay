import { parseAt } from "../../domain/shared/time.ts";
import type { JobLike, JobRecord } from "../contracts/runtime.ts";
import type { RoundLoop } from "../../domain/loops/types.ts";

export function identifierLine(
  job: JobLike | null | undefined,
  loop?: RoundLoop | null,
): string {
  const resolved = loop === undefined ? job?.loop : loop;
  if (!resolved?.id) return String(job?.id ?? "");
  return `${job?.id ?? ""} · ${resolved.id} round ${resolved.round ?? 0}`;
}

export function roundStartedAt(job: JobRecord): number {
  return job.lease?.startedAt ?? job.startedAt ?? parseAt(job.createdAt) ?? Number.NaN;
}
