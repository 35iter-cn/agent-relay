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

  recordRound({ round, runId, at }: { round: number; runId: string; at: string }): T {
    this.record.lastRound = round;
    this.record.lastRunId = runId;
    this.record.lastRunAt = at;
    this.record.lastOutcome = null;
    return this.record;
  }

  recordOutcome({
    outcome,
    messageId,
    countStreak = true,
  }: {
    outcome: string;
    messageId: string | null;
    countStreak?: boolean;
  }): T {
    this.record.lastOutcome = outcome;
    this.record.lastMessageId = messageId;
    if (countStreak)
      this.record.failStreak = outcome === "failed" ? Number(this.record.failStreak ?? 0) + 1 : 0;
    return this.record;
  }

  markSkipped(at: string): T {
    this.record.lastSkipAt = at;
    return this.record;
  }

  clearSkip(): T {
    this.record.lastSkipAt = null;
    return this.record;
  }

  setCron(cron: string): T {
    this.record.cron = cron;
    this.record.lastSkipAt = null;
    return this.record;
  }

  setBot(botId: string): T {
    this.record.botId = botId;
    this.record.failStreak = 0;
    return this.record;
  }
}
