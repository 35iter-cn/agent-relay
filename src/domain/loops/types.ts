export type LoopState = "armed" | "paused" | "deleted";

export interface Loop {
  id: string;
  title: string | null;
  cron: string;
  state: LoopState;
  botId: string | null;
  prompt: string | null;
  promptFile: string | null;
  promptInline: boolean;
  createdAt: string;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastRound: number;
  lastOutcome: string | null;
  lastSkipAt: string | null;
  failStreak: number;
}

export interface LoopRound {
  id: number;
  jobId: number | null;
  loopId: string;
  round: number;
  agentSessionId: string | null;
  threadId: number | null;
  trigger: string | null;
  lateMs: number | null;
  lastLine: string | null;
  startedAt: string;
}

export type LoopMap = Record<string, Loop>;
