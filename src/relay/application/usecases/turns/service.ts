import type { InboundDelivery } from "../../../../shared/messaging.ts";
import { messageText, replyText } from "../../../domain/notices/replies.ts";
import type { Turn, TurnLoopInfo, TurnRequest } from "../../../domain/turns/model.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { CancelTurn } from "./cancel-turn.ts";
import type { TurnEvents } from "./events.ts";
import type { AcceptInbound, SteerWake } from "./intake.ts";
import type { RecoverTurns } from "./recover-turns.ts";
import type { RedeliverTurn } from "./redeliver-turn.ts";
import type { ReplyTurn } from "./reply-turn.ts";
import type { RestartTurn } from "./restart-turn.ts";
import type { TurnScheduler } from "./scheduler.ts";
import type { StopSession } from "./stop-session.ts";
import type { TickTurns } from "./tick-turns.ts";
import type { WorkerPool } from "./worker-pool.ts";
import { now } from "../../../../shared/clock.ts";
export type { TurnLoopInfo };

export class TurnService {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly acceptInboundUsecase: AcceptInbound,
    private readonly steerWakeUsecase: SteerWake,
    private readonly cancelTurnUsecase: CancelTurn,
    private readonly restartTurnUsecase: RestartTurn,
    private readonly redeliverTurnUsecase: RedeliverTurn,
    private readonly stopSessionUsecase: StopSession,
    private readonly recoverTurns: RecoverTurns,
    private readonly tickTurns: TickTurns,
    private readonly turnScheduler: TurnScheduler,
    private readonly workerPool: WorkerPool,
    private readonly turnEvents: TurnEvents,
    private readonly replyTurn: ReplyTurn,
  ) {}

  save(turn: Turn): void {
    this.turnCatalog.save(turn);
  }

  create(request: TurnRequest): Turn {
    return this.turnCatalog.create(request);
  }

  activeForConversation(conversationId: number): Turn | null {
    return this.turnCatalog.activeForConversation(conversationId);
  }

  activeForRound(roundId: number): Turn | null {
    return this.turnCatalog.activeForRound(roundId);
  }

  activeForLoop(loopId: string): Turn | null {
    return this.turnCatalog.activeForLoop(loopId);
  }

  latestForRound(roundId: number): Turn | null {
    return this.turnCatalog.latestForRound(roundId);
  }

  latestForConversation(conversationId: number): Turn | null {
    return this.turnCatalog.latestForConversation(conversationId);
  }

  byId(id: string): Turn | null {
    return this.turnCatalog.byId(id);
  }

  list(): Turn[] {
    return this.turnCatalog.list();
  }

  requestDrain(): void {
    this.turnEvents.requestDrain();
  }

  async acceptInbound(inbound: InboundDelivery): Promise<string> {
    return this.acceptInboundUsecase.execute(inbound);
  }

  async steerWake(request: TurnRequest): Promise<{ turnId: string } | null> {
    return this.steerWakeUsecase.execute(request);
  }

  async cancelTurn(input: { turn?: string | null }) {
    return this.cancelTurnUsecase.execute(input);
  }

  async restartTurn(input: { turn?: string | null; text?: string }) {
    return this.restartTurnUsecase.execute(input);
  }

  async redeliver(input: { turn?: string | null; conversation?: number | null }) {
    return this.redeliverTurnUsecase.execute(input);
  }

  async stopSession(input: { channel: string; thread: string; botId: string }): Promise<void> {
    return this.stopSessionUsecase.execute(input);
  }

  async recover(): Promise<number> {
    return this.recoverTurns.execute();
  }

  async tick(nowMs: number = now()): Promise<void> {
    return this.tickTurns.execute(nowMs);
  }

  async drain(): Promise<void> {
    return this.turnScheduler.drain();
  }

  async shutdown(): Promise<void> {
    return this.workerPool.shutdown();
  }

  busyCounts(): { running: number; queued: number; active: number } {
    return this.turnCatalog.busyCounts();
  }

  finishedSince(atMs: number): number {
    return this.turnCatalog.finishedSince(atMs);
  }

  busyCountsWithin(settleMs: number) {
    return this.turnCatalog.busyCountsWithin(settleMs);
  }

  isBusyForConversation(conversationId: number): boolean {
    return this.turnCatalog.isBusyForConversation(conversationId);
  }

  dropQueued(conversationId: number): string[] {
    return this.turnCatalog.dropQueued(conversationId);
  }

  async replyNow(turnId: string, text: string): Promise<string | null> {
    return this.replyTurn.replyNow(turnId, text);
  }

  async replyToTurn(turn: Turn | null, text: string): Promise<boolean> {
    return this.replyTurn.replyToTurn(turn, text);
  }

  replyText(code: string): string {
    return replyText(code, now());
  }

  noticePrompt(code: string): string {
    return messageText(code, now());
  }
}
