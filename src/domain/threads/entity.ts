export interface ThreadRecordShape {
  key: string;
  conversationId?: number | null;
  threadId?: number | null;
  session?: string;
  rootText?: string | null;
  lastMsgTs?: string | null;
  messageId?: string | null;
  activeJob?: string | null;
  channel?: string | null;
  harnessSessionId?: string | null;
  harnessSessionFile?: string | null;
  deliveryCtx?: unknown;
  noticeId?: string | null;
  resetReason?: string | null;
  resetSession?: unknown;
}

export class Thread<T extends ThreadRecordShape = ThreadRecordShape> {
  constructor(readonly record: T) {}

  bindSoul(soulId: number | null): T {
    (this.record as unknown as { soulId?: number | null }).soulId = soulId;
    return this.record;
  }

  requestReset(reason = "reset"): T {
    this.record.resetReason = reason;
    return this.record;
  }

  setSession(sessionId: string | null, sessionFile: string | null = null): T {
    this.record.harnessSessionId = sessionId;
    this.record.harnessSessionFile = sessionFile;
    return this.record;
  }

  setActiveJob(jobId: string | null, channel?: string | null): T {
    this.record.activeJob = jobId;
    if (channel !== undefined) this.record.channel = channel;
    return this.record;
  }

  touch({
    at,
    messageId,
    rootText,
  }: {
    at?: string | null;
    messageId?: string | null;
    rootText?: string | null;
  }): T {
    if (at !== undefined) this.record.lastMsgTs = at;
    if (messageId !== undefined) this.record.messageId = messageId;
    if (rootText !== undefined) this.record.rootText = rootText;
    return this.record;
  }
}
