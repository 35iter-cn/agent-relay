import type { Conversation, ConversationState } from "../../domain/conversations/model.ts";

export interface HarnessSessionLocation {
  conversationId: number | null;
  loopRoundId: number | null;
  loopId: string | null;
  round: number | null;
  channel: string;
  thread: string;
  botId: string;
  ambiguous: boolean;
}

export interface ConversationRepository {
  byId(id: number): Conversation | null;
  byThread(threadTs: string, botId: string): Conversation | null;
  byThreadAll(threadTs: string): Conversation[];
  list(): Conversation[];
  ensureThread(input: {
    threadTs: string;
    channel: string;
    origin?: string;
    rootText?: string | null;
    rootMessageId?: string | null;
    now: number;
  }): number;
  insert(threadId: number, botId: string, now: number): Conversation;
  save(state: ConversationState): void;
  touchThread(
    threadId: number,
    at: number,
    rootText?: string | null,
    rootMessageId?: string | null,
  ): void;
  threadMessageId(threadId: number): string | null;
  threadTsFor(threadId: number): string | null;
  channelForThread(threadId: number): string | null;
  touchThreadActivity(threadId: number, at: number): void;
  blankAgentSessions(conversationId: number): void;
  setAgentSession(conversationId: number, sessionId: string | null): void;
  latestAgentSession(conversationId: number): string | null;
  prune(nowMs: number, retentionMs: number): { dropped: number; threads: number };
  locateHarnessSession(sessionId: string): HarnessSessionLocation | null;
}
