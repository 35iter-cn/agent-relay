import type { Turn } from "../../domain/turns/model.ts";

export interface TurnRepository {
  get(id: string): Turn | null;
  getRaw(id: string): Turn | null;
  list(): Turn[];
  listNonFinished(): Turn[];
  queued(): Turn[];
  queuedCount(): number;
  runningCount(): number;
  activeForConversation(conversationId: number): Turn | null;
  latestForConversation(conversationId: number): Turn | null;
  latestForRound(roundId: number): Turn | null;
  byDedupe(dedupeId: string): Turn | null;
  byName(name: string): Turn | null;
  retryingDue(nowMs: number): Turn[];
  nextId(): string;
  insert(turn: Turn): Turn;
  save(turn: Turn): void;
  delete(id: string): void;
  pruneFinished(cutoffMs: number): number;
  addSteer(
    turnId: string,
    steer: {
      ts: string | null;
      messageId: string | null;
      at: number;
      text: string;
      disposition: string | null;
      kind?: string | null;
    },
  ): void;
  listSteers(turnId: string): Array<Record<string, unknown>>;
  countNonFinished(): number;
}
