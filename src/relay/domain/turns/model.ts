import type { InboundAttachment } from "../../../shared/messaging.ts";

export type TurnId = string;

export type TurnStatus =
  | "queued"
  | "running"
  | "answered"
  | "retrying"
  | "done"
  | "failed"
  | "cancelled"
  | "interrupted";

export type TurnOrigin =
  | "human"
  | "schedule"
  | "wake"
  | "loop"
  | "auto_wake"
  | "steer_resend"
  | "stall_restart"
  | "boot_resume";

export interface TurnLease {
  pid: number | null;
  startTicks: string | null;
  poolId: string | null;
  sessionId: string | null;
  startedAt: number | null;
}

export interface TurnState {
  id: TurnId;
  conversationId: number | null;
  loopId: string | null;
  loopRoundId: number | null;
  origin: TurnOrigin;
  status: TurnStatus;
  promptText: string;
  promptFile: string | null;
  promptName: string | null;
  name: string | null;
  dedupeId: string | null;
  botId: string | null;
  channel: string | null;
  thread: string | null;
  replyTo: string | null;
  messageId: string | null;
  rootText: string;
  boundKey: string | null;
  channelPost: string | null;
  authorId: string | null;
  authorBotId: string | null;
  authorUsername: string | null;
  authorType: string | null;
  mentioned: string[];
  attachments: InboundAttachment[];
  noticeId: number | null;
  noticeSent: boolean;
  createdAt: number;
  updatedAt: number;
  dueAt: number | null;
  expiresAt: number | null;
  lateMs: number | null;
  elapsedMs: number | null;
  attempts: number;
  retryAt: number | null;
  emptyRetryAt: number | null;
  waitFor: string | null;
  waitLoggedAt: number | null;
  errorCode: string | null;
  errorText: string | null;
  resultText: string | null;
  raw: string | null;
  noop: boolean;
  auto: string | null;
  mergedInto: string | null;
  retriedBy: string | null;
  chain: number;
  agentSessionId: string | null;
  instanceId: string | null;
  lease: TurnLease | null;
  startedAt: number | null;
  turnStartedAt: number | null;
  turnWaitingAt: number | null;
  waitingFirstFrame: boolean;
  activityOpen: Record<string, unknown> | null;
  activityAt: number | null;
  lastActivityAt: number | null;
  stallNotifiedAt: number | null;
  stallSilenceMs: number | null;
  stallReason: string | null;
  stallTool: string | null;
  stallRunningMs: number | null;
  stallCancelled: boolean;
  askDeclines: number;
  askDeclinedAt: number | null;
  askRestart: boolean;
  loopNoticeAt: number | null;
  loopNoticeCount: number;
  loopParkedAt: number | null;
  parkedRoundMinutes: number | null;
  cutoffAt: number | null;
  cutoffBasis: string | null;
  autoTerminated: string | null;
}

export interface TurnRequest {
  origin: TurnOrigin;
  conversationId?: number | null;
  loopId?: string | null;
  loopRoundId?: number | null;
  promptText: string;
  promptFile?: string | null;
  promptName?: string | null;
  name?: string | null;
  dedupeId?: string | null;
  botId?: string | null;
  channel?: string | null;
  thread?: string | null;
  replyTo?: string | null;
  messageId?: string | null;
  rootText?: string;
  boundKey?: string | null;
  channelPost?: string | null;
  authorId?: string | null;
  authorBotId?: string | null;
  authorUsername?: string | null;
  authorType?: string | null;
  mentioned?: string[];
  attachments?: InboundAttachment[];
  noticeId?: number | null;
  dueAt?: number | null;
  expiresAt?: number | null;
  lateMs?: number | null;
  chain?: number;
  status?: TurnStatus;
  auto?: string | null;
  mergedInto?: string | null;
  emptyRetryAt?: number | null;
  agentSessionId?: string | null;
}

export interface TurnLoopInfo {
  id: string;
  title: string | null;
  round: number;
  prompt: string;
  promptFile: string;
  last: string;
  trigger: string;
  lateMs: number;
  botId: string;
}

export const FINISHED_STATUSES = new Set<TurnStatus>([
  "done",
  "failed",
  "cancelled",
  "interrupted",
]);

export function isFinished(turn: Pick<TurnState, "status"> | null | undefined): boolean {
  return Boolean(turn && FINISHED_STATUSES.has(turn.status));
}

export function isConversationOrigin(origin: TurnOrigin): boolean {
  return origin !== "loop";
}

export function turnLabel(turn: Pick<TurnState, "id" | "loopId" | "loopRoundId">): string {
  if (turn.loopId && turn.loopRoundId != null) return `${turn.id} · ${turn.loopId} round`;
  return turn.id;
}

export class Turn {
  constructor(readonly state: TurnState) {}

  get id(): TurnId {
    return this.state.id;
  }

  get finished(): boolean {
    return isFinished(this.state);
  }

  private touch(at: number): TurnState {
    this.state.updatedAt = at;
    return this.state;
  }

  queue(at: number): TurnState {
    if (this.finished) return this.state;
    this.state.status = "queued";
    return this.touch(at);
  }

  start({ instanceId, startedAt, at }: { instanceId: string; startedAt: number; at: number }) {
    if (this.finished || this.state.status !== "queued") return this.state;
    this.state.status = "running";
    this.state.instanceId = instanceId;
    this.state.retryAt = null;
    this.state.lease = {
      pid: null,
      startTicks: null,
      poolId: null,
      sessionId: null,
      startedAt,
    };
    return this.touch(at);
  }

  bindLease(lease: TurnLease | null): TurnState {
    this.state.lease = lease;
    return this.state;
  }

  beginFrames(at: number): TurnState {
    this.state.waitingFirstFrame = false;
    this.state.turnStartedAt = at;
    this.state.activityAt = at;
    return this.state;
  }

  waitForFrame(at: number): TurnState {
    this.state.waitingFirstFrame = true;
    this.state.turnWaitingAt = at;
    return this.state;
  }

  clearWaiting(): TurnState {
    this.state.waitingFirstFrame = false;
    this.state.turnWaitingAt = null;
    return this.state;
  }

  recordActivity(at: number, open: Record<string, unknown> | null): TurnState {
    this.state.activityOpen = open;
    this.state.activityAt = at;
    this.state.lastActivityAt = at;
    return this.state;
  }

  markProgress(at: number): TurnState {
    this.state.lastActivityAt = at;
    this.state.activityAt = at;
    return this.state;
  }

  recordStall(input: {
    reason: string;
    tool: string | null;
    runningMs: number | null;
    silenceMs: number;
    at: number;
    lastActivityAt: number;
  }): TurnState {
    this.state.stallNotifiedAt = input.at;
    this.state.stallReason = input.reason;
    this.state.stallTool = input.tool;
    this.state.stallRunningMs = input.runningMs;
    this.state.stallSilenceMs = input.silenceMs;
    this.state.lastActivityAt = input.lastActivityAt;
    return this.state;
  }

  recordLoopNotice(at: number, count: number): TurnState {
    this.state.loopNoticeAt = at;
    this.state.loopNoticeCount = count;
    return this.state;
  }

  parkLoop(at: number, parkedMinutes: number, cutoffAt: number): TurnState {
    this.state.loopParkedAt = at;
    this.state.parkedRoundMinutes = parkedMinutes;
    this.state.cutoffAt = cutoffAt;
    return this.state;
  }

  recordCutoff(input: {
    at: number;
    basis: string;
    updatedAt: number;
    stalled?: boolean;
  }): TurnState {
    this.state.stallCancelled = input.stalled ?? true;
    this.state.cutoffAt = input.at;
    this.state.cutoffBasis = input.basis;
    return this.touch(input.updatedAt);
  }

  startFramesStaleFix(): void {
    this.state.activityAt ??= this.state.turnStartedAt;
  }

  recordAskDecline(at: number): number {
    this.state.askDeclines += 1;
    this.state.askDeclinedAt = at;
    this.touch(at);
    return this.state.askDeclines;
  }

  requestAskRestart(): TurnState {
    this.state.askRestart = true;
    return this.state;
  }

  clearAskRestart(at: number): TurnState {
    this.state.askRestart = false;
    return this.touch(at);
  }

  markEmptyRetry(at: number): TurnState {
    this.state.emptyRetryAt = at;
    return this.touch(at);
  }

  markDelivered(at: number, resultText?: string | null): TurnState {
    this.state.status = "done";
    if (resultText !== undefined) this.state.resultText = resultText;
    this.state.lease = null;
    return this.touch(at);
  }

  settleDelivery({
    at,
    noop,
    keepFailed,
  }: {
    at: number;
    noop?: boolean;
    keepFailed?: boolean;
  }): TurnState {
    if (!(keepFailed && this.state.status === "failed")) this.state.status = "done";
    if (noop) this.state.noop = true;
    if (at !== undefined) this.state.updatedAt = at;
    return this.state;
  }

  markQuiet(at: number): TurnState {
    this.state.status = "done";
    this.state.noop = true;
    return this.touch(at);
  }

  markAnswered(at: number, resultText: string | null, raw: string | null): TurnState {
    this.state.status = "answered";
    this.state.resultText = resultText;
    this.state.raw = raw;
    this.state.lease = null;
    return this.touch(at);
  }

  markHandled(at: number): TurnState {
    this.state.status = "done";
    this.state.resultText = null;
    this.state.lease = null;
    return this.touch(at);
  }

  markFailed({
    at,
    errorCode,
    errorText,
    raw,
    resultText,
  }: {
    at: number;
    errorCode?: string | null;
    errorText?: string | null;
    raw?: string | null;
    resultText?: string | null;
  }): TurnState {
    this.state.status = "failed";
    if (errorCode !== undefined) this.state.errorCode = errorCode;
    if (errorText !== undefined) this.state.errorText = errorText;
    if (raw !== undefined) this.state.raw = raw;
    if (resultText !== undefined) this.state.resultText = resultText;
    this.state.lease = null;
    return this.touch(at);
  }

  cancel({ error = "cancelled", at }: { error?: string; at: number }): TurnState {
    this.state.status = "cancelled";
    this.state.errorText = error;
    return this.touch(at);
  }

  interrupt({
    at,
    scheduled,
    error,
  }: {
    at: number;
    scheduled: boolean;
    error?: string;
  }): TurnState {
    this.state.status = scheduled ? "cancelled" : "interrupted";
    if (scheduled) this.state.errorText = error ?? "interrupted";
    this.state.lease = null;
    this.state.resultText = null;
    this.state.activityOpen = null;
    return this.touch(at);
  }

  defer({ retryAt, at }: { retryAt: number; at: number }): TurnState {
    this.state.status = "queued";
    this.state.waitFor = null;
    this.state.attempts += 1;
    this.state.retryAt = retryAt;
    this.state.lease = null;
    return this.touch(at);
  }

  scheduleDeliveryRetry(retryAt: number, error: string, at: number): TurnState {
    this.state.status = "retrying";
    this.state.errorText = error;
    this.state.updatedAt = at;
    return this.state;
  }

  resumeDelivery(at: number): TurnState {
    this.state.status = "answered";
    return this.touch(at);
  }

  redeliver(at: number): TurnState {
    this.state.status = "answered";
    this.state.errorText = null;
    return this.touch(at);
  }

  markRunningStart(startedAt: number, at: number): TurnState {
    this.state.startedAt = startedAt;
    return this.touch(at);
  }

  finishElapsed(elapsedMs: number, at?: number): TurnState {
    this.state.elapsedMs = elapsedMs;
    if (at !== undefined) this.state.updatedAt = at;
    return this.state;
  }

  bindPrompt(input: { name: string | null; promptFile: string | null }): TurnState {
    this.state.promptName = input.name;
    this.state.promptFile = input.promptFile;
    return this.state;
  }

  bindTarget(input: {
    conversationId?: number | null;
    loopRoundId?: number | null;
    channel?: string | null;
    thread?: string | null;
    replyTo?: string | null;
    botId?: string | null;
  }): TurnState {
    if (input.conversationId !== undefined) this.state.conversationId = input.conversationId;
    if (input.loopRoundId !== undefined) this.state.loopRoundId = input.loopRoundId;
    if (input.channel !== undefined) this.state.channel = input.channel;
    if (input.thread !== undefined) this.state.thread = input.thread;
    if (input.replyTo !== undefined) this.state.replyTo = input.replyTo;
    if (input.botId !== undefined) this.state.botId = input.botId;
    return this.state;
  }

  markNoticeSent(): TurnState {
    this.state.noticeSent = true;
    return this.state;
  }

  bindNotice(noticeId: number): TurnState {
    this.state.noticeId = noticeId;
    return this.state;
  }

  bindPromptName(name: string | null): TurnState {
    this.state.promptName = name;
    return this.state;
  }

  setError(text: string): TurnState {
    this.state.errorText = text;
    return this.state;
  }

  ensureErrorCode(code: string): TurnState {
    if (!this.state.errorCode) this.state.errorCode = code;
    return this.state;
  }

  markAuto(auto: string): TurnState {
    this.state.auto = auto;
    return this.state;
  }

  mergeInto(targetId: string): TurnState {
    this.state.mergedInto = targetId;
    return this.state;
  }

  markNoticeError(code: string): TurnState {
    this.state.errorCode = code;
    return this.state;
  }
}
