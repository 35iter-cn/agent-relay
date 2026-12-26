import type { Job, MediaPayload } from "./types.ts";
import { planParts, type DeliveryStep } from "./delivery.ts";
import { isLeaseAlive } from "./lease.ts";

export type NextAction =
  | { type: "none" }
  | { type: "rerun" }
  | { type: "reap-then-interrupt"; pid: number | null }
  | { type: "interrupt-pooled"; pid: number | null; poolId: string; sessionId: string | null }
  | { type: "interrupt" }
  | { type: "resend"; parts: DeliveryStep[] }
  | { type: "retry-delivery" }
  | { type: "finish" };

export function nextAction(
  job: Job,
  {
    canEdit = false,
    chunkLimit,
    media = null,
    readStartTicks,
    probeAlive,
  }: {
    canEdit?: boolean;
    chunkLimit: number;
    media?: MediaPayload | null;
    readStartTicks: (pid: unknown) => string | null;
    probeAlive?: (pid: unknown) => boolean;
  },
): NextAction {
  switch (job.status) {
    case "scheduled":
      return { type: "none" };
    case "queued":
      return { type: "rerun" };
    case "running":
      // Pooled ACP leases share a pid across sessions — never SIGTERM by pid alone (C-7).
      if (job.lease?.poolId) {
        return isLeaseAlive(job.lease, { readStartTicks, probeAlive })
          ? {
              type: "interrupt-pooled",
              pid: job.lease.pid ?? null,
              poolId: job.lease.poolId,
              sessionId: job.lease.sessionId ?? null,
            }
          : { type: "interrupt" };
      }
      return isLeaseAlive(job.lease, { readStartTicks, probeAlive })
        ? { type: "reap-then-interrupt", pid: job.lease?.pid ?? null }
        : { type: "interrupt" };
    case "answered":
      return {
        type: "resend",
        parts: planParts({
          answer: media ? media.text : job.answer,
          parts: job.parts,
          chunkLimit,
          canEdit,
          media,
        }),
      };
    case "retrying":
      return { type: "retry-delivery" };
    default:
      return { type: "finish" };
  }
}
