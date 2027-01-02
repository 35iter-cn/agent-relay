export interface ThreadRef {
  channel: string;
  threadTs: string;
}

export function sameThread(a: ThreadRef | null | undefined, b: ThreadRef | null | undefined) {
  return Boolean(a && b && a.channel === b.channel && a.threadTs === b.threadTs);
}

export interface ConversationState {
  id: number;
  threadId: number;
  threadTs: string;
  channel: string;
  rootText: string | null;
  rootMessageId: string | null;
  botId: string;
  agentSessionId: string | null;
  activeTurnId: string | null;
  resetPending: boolean;
  resetReason: string | null;
  soulId: number | null;
  createdAt: number;
  updatedAt: number;
}

export class Conversation {
  constructor(readonly state: ConversationState) {}

  get id(): number {
    return this.state.id;
  }

  get thread(): ThreadRef {
    return { channel: this.state.channel, threadTs: this.state.threadTs };
  }

  get botId(): string {
    return this.state.botId;
  }

  get agentSessionId(): string | null {
    return this.state.agentSessionId;
  }

  get activeTurnId(): string | null {
    return this.state.activeTurnId;
  }

  adoptSession(sessionId: string | null, at: number): ConversationState {
    this.state.agentSessionId = sessionId;
    this.state.updatedAt = at;
    return this.state;
  }

  requestReset(reason: string, at: number): ConversationState {
    this.state.resetPending = true;
    this.state.resetReason = reason;
    this.state.updatedAt = at;
    return this.state;
  }

  clearReset(at: number): ConversationState {
    this.state.resetPending = false;
    this.state.resetReason = null;
    this.state.updatedAt = at;
    return this.state;
  }

  setActiveTurn(turnId: string | null, at: number): ConversationState {
    this.state.activeTurnId = turnId;
    this.state.updatedAt = at;
    return this.state;
  }

  bindSoul(soulId: number | null, at: number): ConversationState {
    this.state.soulId = soulId;
    this.state.updatedAt = at;
    return this.state;
  }

  touchThread(rootText: string | null, rootMessageId: string | null, at: number): void {
    if (rootText && !this.state.rootText) this.state.rootText = rootText;
    if (rootMessageId && !this.state.rootMessageId) this.state.rootMessageId = rootMessageId;
    this.state.updatedAt = at;
  }

  workerSession(): string {
    return `conversation-${this.state.id}`;
  }
}

export function newConversationState(input: {
  id: number;
  threadId: number;
  threadTs: string;
  channel: string;
  botId: string;
  rootText?: string | null;
  rootMessageId?: string | null;
  now: number;
}): ConversationState {
  return {
    id: input.id,
    threadId: input.threadId,
    threadTs: input.threadTs,
    channel: input.channel,
    rootText: input.rootText ?? null,
    rootMessageId: input.rootMessageId ?? null,
    botId: input.botId,
    agentSessionId: null,
    activeTurnId: null,
    resetPending: false,
    resetReason: null,
    soulId: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}
