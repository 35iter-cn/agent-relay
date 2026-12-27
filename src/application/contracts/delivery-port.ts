import type { ReplyTarget } from "./messaging.ts";
import type { DeliverySegment, JobRecord, RoundState, TurnRunRecord } from "./runtime.ts";

export interface DeliveryPort {
  deliver(job: JobRecord): Promise<{ failed: boolean; retryable: boolean }>;
  deliverRound(job: JobRecord): Promise<unknown>;
  deliverRoundMessage(
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
    state: RoundState,
  ): Promise<void>;
  dropQueued(key: string | null | undefined): string[];
  isAnswerSegment(reason: string | null | undefined, text: string): boolean;
  notRunningText(): string;
  redeliver(input?: { job?: string | null; key?: string | null }): Promise<unknown>;
  replyToJob(job: JobRecord | null, text: string): Promise<boolean>;
  sendAnswerSegment(job: JobRecord, segment: DeliverySegment, run: TurnRunRecord): Promise<void>;
  sendContext(job: JobRecord): ReplyTarget;
  settleRoundDelivery(job: JobRecord, delivered: unknown): Promise<unknown>;
  startDueDeliveries(route: (job: JobRecord) => Promise<void>): Promise<unknown>;
}
