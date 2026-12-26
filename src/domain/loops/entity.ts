import type { Loop as LoopShape, LoopState } from "./types.ts";

export interface LoopRuntimeExtras {
  lastMessageId?: string | null;
  createdBy?: unknown;
}

export type LoopAggregateShape = LoopShape & LoopRuntimeExtras;

export class Loop<T extends LoopAggregateShape = LoopAggregateShape> {
  constructor(readonly record: T) {}

  arm(): T {
    this.record.state = "armed";
    this.record.failStreak = 0;
    return this.record;
  }

  pause(): T {
    this.record.state = "paused";
    return this.record;
  }

  setState(state: LoopState): T {
    this.record.state = state;
    if (state === "armed") this.record.failStreak = 0;
    return this.record;
  }

  recordRound({
    round,
    runId,
    at,
    trigger,
    lateMs,
  }: {
    round: number;
    runId: string;
    at: string;
    trigger: string;
    lateMs: number;
  }): T {
    this.record.lastRound = round;
    this.record.lastRunId = runId;
    this.record.lastRunAt = at;
    this.record.lastOutcome = null;
    this.record.lastMessageId = null;
    this.record.lastSkipAt = null;
    this.record.failStreak = 0;
    void trigger;
    void lateMs;
    return this.record;
  }

  recordOutcome({ outcome, messageId }: { outcome: string; messageId: string | null }): T {
    this.record.lastOutcome = outcome;
    this.record.lastMessageId = messageId;
    this.record.failStreak = outcome === "failed" ? Number(this.record.failStreak ?? 0) + 1 : 0;
    return this.record;
  }
}
