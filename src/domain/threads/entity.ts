import type { ConversationRecord, DeliveryContext } from "./types.ts";

export class Thread<T extends ConversationRecord = ConversationRecord> {
  constructor(readonly record: T) {}

  bindSoul(soulId: number | null): T {
    (this.record as unknown as { soulId?: number | null }).soulId = soulId;
    return this.record;
  }

  requestReset(reason: string, session: unknown): T {
    this.record.resetReason = reason;
    this.record.resetSession = session;
    return this.record;
  }

  setSession(sessionId: string | null, sessionFile: string | null = null): T {
    this.record.harnessSessionId = sessionId;
    this.record.harnessSessionFile = sessionFile;
    return this.record;
  }

  setSessionFile(sessionFile: string | null): T {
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
    channel,
  }: {
    at?: string | null;
    messageId?: string | null;
    rootText?: string | null;
    channel?: string | null;
  }): T {
    if (at !== undefined) this.record.lastMsgTs = at;
    if (messageId !== undefined) this.record.messageId = messageId;
    if (rootText !== undefined) this.record.rootText = rootText;
    if (channel !== undefined) this.record.channel = channel;
    return this.record;
  }

  bindDeliveryContext(ctx: DeliveryContext, channel?: string | null): T {
    this.record.deliveryCtx = ctx;
    if (channel !== undefined) this.record.channel = channel;
    return this.record;
  }

  setNoticeId(noticeId: string): T {
    this.record.noticeId = noticeId;
    return this.record;
  }

  clearReset(): T {
    delete this.record.resetReason;
    delete this.record.resetSession;
    return this.record;
  }
}
