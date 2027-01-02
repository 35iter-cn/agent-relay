export type ScheduleKind = "schedule" | "wake";

export type ScheduleStatus = "scheduled" | "firing" | "fired" | "merged" | "cancelled" | "failed";

export interface ScheduleState {
  id: string;
  name: string;
  kind: ScheduleKind;
  promptText: string;
  promptFile: string | null;
  dueAt: number | null;
  expiresAt: number | null;
  joinCurrent: boolean;
  lateMs: number | null;
  waitLoggedAt: number | null;
  status: ScheduleStatus;
  targetConversationId: number | null;
  targetLoopRoundId: number | null;
  channel: string | null;
  thread: string | null;
  replyTo: string | null;
  botId: string | null;
  originTurnId: string | null;
  originDepth: number;
  firedTurnId: string | null;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
}

export class Schedule {
  constructor(readonly state: ScheduleState) {}

  get id(): string {
    return this.state.id;
  }

  get target() {
    return {
      conversationId: this.state.targetConversationId,
      loopRoundId: this.state.targetLoopRoundId,
    };
  }

  markWaiting(at: number): ScheduleState {
    this.state.waitLoggedAt = at;
    this.state.updatedAt = at;
    return this.state;
  }

  markFiring(at: number): ScheduleState {
    this.state.status = "firing";
    this.state.updatedAt = at;
    return this.state;
  }

  markFired(turnId: string, at: number): ScheduleState {
    this.state.status = "fired";
    this.state.firedTurnId = turnId;
    this.state.updatedAt = at;
    return this.state;
  }

  markMerged(turnId: string, at: number): ScheduleState {
    this.state.status = "merged";
    this.state.firedTurnId = turnId;
    this.state.updatedAt = at;
    return this.state;
  }

  markCancelled(at: number, error?: string): ScheduleState {
    this.state.status = "cancelled";
    if (error) this.state.errorCode = error;
    this.state.updatedAt = at;
    return this.state;
  }

  markFailed(code: string, at: number): ScheduleState {
    this.state.status = "failed";
    this.state.errorCode = code;
    this.state.updatedAt = at;
    return this.state;
  }
}
