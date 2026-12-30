import type { ReplyTarget } from "./messaging.ts";
import type { JobRecord } from "./runtime.ts";

export interface DeliveryPort {
  deliver(job: JobRecord): Promise<{ failed: boolean; retryable: boolean }>;
  deliverRound(job: JobRecord): Promise<unknown>;
  dropQueued(key: string | null | undefined): string[];
  notRunningText(): string;
  redeliver(input?: { job?: string | null; key?: string | null }): Promise<unknown>;
  replyToJob(job: JobRecord | null, text: string): Promise<boolean>;
  sendContext(job: JobRecord): ReplyTarget;
  settleRoundDelivery(job: JobRecord, delivered: unknown): Promise<unknown>;
  startDueDeliveries(route: (job: JobRecord) => Promise<void>): Promise<unknown>;
}
