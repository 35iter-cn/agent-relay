import type {
  JobActivity,
  JobLease,
  JobPart,
  JobReceipt,
  JobRecord,
  JobStatus,
  ToolActivity,
} from "./types.ts";

export type JobAggregateShape = JobRecord;

export class Job<T extends JobAggregateShape = JobAggregateShape> {
  constructor(readonly record: T) {}

  start({ instanceId, startedAt, at }: { instanceId: string; startedAt: number; at: string }): T {
    this.record.status = "running";
    this.record.instanceId = instanceId;
    this.record.retryAt = null;
    this.record.lease = { pid: null, startTicks: null, startedAt };
    this.record.updatedAt = at;
    return this.record;
  }

  fail({
    error,
    code,
    loopRoundStatus,
    answer,
    at,
  }: {
    error: string;
    code?: string;
    loopRoundStatus?: string | null;
    answer?: string | null;
    at: string;
  }): T {
    this.record.status = "failed";
    this.record.error = error;
    if (code !== undefined) this.record.code = code;
    if (loopRoundStatus !== undefined) this.record.loopRoundStatus = loopRoundStatus;
    if (answer !== undefined) this.record.answer = answer;
    this.record.updatedAt = at;
    return this.record;
  }

  cancel({ error = "cancelled", at }: { error?: string; at: string }): T {
    this.record.status = "cancelled";
    this.record.error = error;
    this.record.updatedAt = at;
    return this.record;
  }

  addSteer(steer: NonNullable<JobRecord["steers"]>[number]): T {
    this.record.steers = [...(this.record.steers ?? []), steer];
    return this.record;
  }

  markDelivered({ at, answer }: { at: string; answer?: string | null }): T {
    this.record.status = "done";
    if (answer !== undefined) this.record.answer = answer;
    this.record.lease = null;
    this.record.updatedAt = at;
    return this.record;
  }

  bindLease(lease: JobLease | null): T {
    this.record.lease = lease;
    return this.record;
  }

  defer({ retryAt, at }: { retryAt: string; at: string }): T {
    this.record.status = "queued";
    delete this.record.waitFor;
    this.record.attempts = Number(this.record.attempts ?? 0) + 1;
    this.record.retryAt = retryAt;
    this.record.lease = null;
    this.record.updatedAt = at;
    return this.record;
  }

  interrupt({ scheduled, at }: { scheduled: boolean; at: string }): T {
    this.record.status = scheduled ? "cancelled" : "interrupted";
    if (scheduled) this.record.error = "interrupted";
    this.record.lease = null;
    this.record.answer = undefined;
    this.record.progress = null;
    this.record.updatedAt = at;
    return this.record;
  }

  endRound({
    status,
    code,
    raw,
    at,
  }: {
    status: JobStatus;
    code: string;
    raw: string | null;
    at: string;
  }): T {
    this.record.status = status;
    this.record.answer = null;
    this.record.raw = raw;
    if (code) this.record.code = code;
    this.record.lease = null;
    this.record.loopOutput = null;
    this.record.loopRoundStatus = status;
    this.record.updatedAt = at;
    return this.record;
  }

  applyResult({
    status,
    answer,
    raw,
    code,
    loop,
    error,
    at,
  }: {
    status: JobStatus;
    answer: string | null;
    raw: string | null;
    code?: string | null;
    loop?: { output: string | null; roundStatus: JobStatus } | null;
    error?: string | null;
    at: string;
  }): T {
    this.record.status = status;
    this.record.answer = answer;
    this.record.raw = raw;
    if (code) this.record.code = code;
    if (error !== undefined) this.record.error = error;
    this.record.lease = null;
    if (loop) {
      this.record.loopOutput = loop.output;
      this.record.loopRoundStatus = loop.roundStatus;
    }
    this.record.updatedAt = at;
    return this.record;
  }

  markQueued(at?: string): T {
    this.record.status = "queued";
    if (at !== undefined) this.record.updatedAt = at;
    return this.record;
  }

  retryDelivery({ deliveryRetryAt, at }: { deliveryRetryAt: string; at?: string }): T {
    this.record.status = "retrying";
    this.record.deliveryRetryAt = deliveryRetryAt;
    if (at !== undefined) this.record.updatedAt = at;
    return this.record;
  }

  settleDelivery({
    at,
    noop,
    keepFailed,
  }: {
    at?: string;
    noop?: boolean;
    keepFailed?: boolean;
  }): T {
    if (!(keepFailed && this.record.status === "failed")) this.record.status = "done";
    this.record.answer = undefined;
    if (noop) this.record.noop = true;
    if (at !== undefined) this.record.updatedAt = at;
    return this.record;
  }

  resumeDelivery(at?: string): T {
    this.record.status = "answered";
    if (at !== undefined) this.record.updatedAt = at;
    return this.record;
  }

  clearPending(): T {
    this.record.answer = null;
    this.record.progress = null;
    return this.record;
  }

  markQuiet({ at }: { at: string }): T {
    this.record.status = "done";
    this.record.noop = true;
    this.record.updatedAt = at;
    return this.record;
  }

  markNoticeSent(): T {
    this.record.noticeSent = true;
    return this.record;
  }

  redeliver({ at }: { at: string }): T {
    this.record.status = "answered";
    this.record.error = null;
    this.record.deliveryAttempts = 0;
    this.record.updatedAt = at;
    return this.record;
  }

  releaseWait({ at }: { at: string }): T {
    delete this.record.waitFor;
    this.record.updatedAt = at;
    return this.record;
  }

  markEmptyRetry({ at }: { at: string }): T {
    this.record.emptyRetryAt = at;
    this.record.updatedAt = at;
    return this.record;
  }

  markProgress(progress: unknown, at: string): T {
    this.record.progress = progress;
    this.record.updatedAt = at;
    return this.record;
  }

  dropProgress(): T {
    this.record.progress = null;
    return this.record;
  }

  noteError(error: string): T {
    this.record.error = error;
    return this.record;
  }

  setPart(part: JobPart): T {
    this.record.parts = [...(this.record.parts ?? []).filter((item) => item.i !== part.i), part];
    return this.record;
  }

  touch(at: string): T {
    this.record.updatedAt = at;
    return this.record;
  }

  markCode(code: string): T {
    this.record.code = code;
    return this.record;
  }

  ensureCode(code: string): T {
    if (!this.record.code) this.record.code = code;
    return this.record;
  }

  holdForSettled(): T {
    this.record.waitFor = "settled";
    return this.record;
  }

  finishElapsed({ elapsedMs, at }: { elapsedMs: number; at?: string }): T {
    this.record.elapsedMs = elapsedMs;
    if (at !== undefined) this.record.updatedAt = at;
    return this.record;
  }

  setElapsed(elapsedMs: number): T {
    this.record.elapsedMs = elapsedMs;
    return this.record;
  }

  markRunningStart({ startedAt, at }: { startedAt: number; at: string }): T {
    this.record.startedAt = startedAt;
    this.record.updatedAt = at;
    return this.record;
  }

  recordDeliveryFailure({ at, error }: { at: string; error: string }): T {
    this.record.deliveryAttempts = Number(this.record.deliveryAttempts ?? 0) + 1;
    this.record.deliveryFailedAt = this.record.deliveryFailedAt ?? at;
    this.record.deliveryError = error;
    return this.record;
  }

  recordDeliveryAttempt({ attempt, failedAt }: { attempt: number; failedAt: string }): T {
    this.record.deliveryAttempts = attempt;
    this.record.deliveryFailedAt = failedAt;
    return this.record;
  }

  clearDeliveryFailure(): T {
    this.record.deliveryAttempts = 0;
    this.record.deliveryFailedAt = undefined;
    this.record.deliveryError = undefined;
    this.record.deliveryRetryAt = undefined;
    return this.record;
  }

  recordStall({
    notifiedAt,
    silenceMs,
    reason,
    tool,
    runningMs,
    lastActivityAt,
  }: {
    notifiedAt: string;
    silenceMs: number;
    reason: string;
    tool: string | null;
    runningMs: number | null;
    lastActivityAt: string;
  }): T {
    this.record.stallNotifiedAt = notifiedAt;
    this.record.stallSilenceMs = silenceMs;
    this.record.stallReason = reason;
    this.record.stallTool = tool;
    this.record.stallRunningMs = runningMs;
    this.record.lastActivityAt = lastActivityAt;
    return this.record;
  }

  recordLoopNotice({ at, count }: { at: string; count: number }): T {
    this.record.loopNoticeCount = count;
    this.record.loopNoticeAt = at;
    return this.record;
  }

  parkLoop({
    at,
    parkedMinutes,
    cutoffAt,
  }: {
    at: string;
    parkedMinutes: number;
    cutoffAt: string;
  }): T {
    this.record.loopParkedAt = at;
    this.record.parkedRoundMinutes = parkedMinutes;
    this.record.cutoffAt = cutoffAt;
    return this.record;
  }

  recordAskDecline(at: string): number {
    const n = Number(this.record.askDeclines ?? 0) + 1;
    this.record.askDeclines = n;
    this.record.askDeclinedAt = at;
    this.record.updatedAt = at;
    return n;
  }

  requestAskRestart(): T {
    this.record.askRestart = true;
    return this.record;
  }

  clearAskRestart(at: string): T {
    delete this.record.askRestart;
    this.record.updatedAt = at;
    return this.record;
  }

  recordCutoff({
    at,
    basis,
    updatedAt,
    stalled = true,
  }: {
    at: string;
    basis: string;
    updatedAt: string;
    stalled?: boolean;
  }): T {
    this.record.stallCancelled = stalled;
    this.record.cutoffAt = at;
    this.record.cutoffBasis = basis;
    this.record.updatedAt = updatedAt;
    return this.record;
  }

  attachLoop(loop: NonNullable<JobRecord["loop"]>): T {
    this.record.loop = loop;
    return this.record;
  }

  resumeLoop(loop: NonNullable<JobRecord["loop"]>): T {
    this.record.loop = { ...loop, resume: true };
    return this.record;
  }

  asLoop(loop: NonNullable<JobRecord["loop"]>, targetRoundId?: number | null): T {
    this.record.kind = "loop";
    this.record.loop = loop;
    if (targetRoundId !== undefined) this.record.targetRoundId = targetRoundId;
    return this.record;
  }

  bindNotice(noticeId: string): T {
    this.record.noticeId = noticeId;
    return this.record;
  }

  recordActivity(at: number, open: ToolActivity | null): T {
    const activity: JobActivity = { at, open };
    this.record.activity = activity;
    return this.record;
  }

  waitForFrame(at: number): T {
    this.record.waitingFirstFrame = true;
    this.record.turnWaitingAt = at;
    return this.record;
  }

  startFrames(at: number): T {
    this.record.waitingFirstFrame = false;
    this.record.turnStartedAt = at;
    this.record.activity = { at, open: this.record.activity?.open ?? null };
    return this.record;
  }

  clearWaiting(): T {
    this.record.waitingFirstFrame = false;
    this.record.turnWaitingAt = null;
    return this.record;
  }

  clearReceipts(): T {
    this.record.receipts = [];
    return this.record;
  }

  addReceipt(receipt: JobReceipt): T {
    this.record.receipts = [...(this.record.receipts ?? []), receipt];
    return this.record;
  }

  mergeInto(target: string): T {
    this.record.mergedInto = target;
    return this.record;
  }

  bindTarget({
    key,
    session,
    inbound,
  }: {
    key: string;
    session: string | null;
    inbound: JobRecord["inbound"];
  }): T {
    this.record.key = key;
    this.record.session = session;
    this.record.inbound = inbound;
    return this.record;
  }

  bindPrompt({ name, promptFile }: { name: string; promptFile: string }): T {
    this.record.inbound = { ...this.record.inbound, name, promptFile };
    return this.record;
  }

  markWaiting(at: string): T {
    this.record.waitLoggedAt = at;
    return this.record;
  }

  queueScheduled({ at, lateMs }: { at: string; lateMs: number }): T {
    this.record.status = "queued";
    this.record.updatedAt = at;
    this.record.lateMs = lateMs;
    this.record.waitLoggedAt = undefined;
    return this.record;
  }

  markAuto(auto: string): T {
    this.record.auto = auto;
    return this.record;
  }
}
