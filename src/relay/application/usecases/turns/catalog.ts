import type { InboundAttachment } from "../../../../shared/messaging.ts";
import { isFinished, Turn, type TurnRequest, type TurnState } from "../../../domain/turns/model.ts";
import type { TurnRepository } from "../../ports/turns.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class TurnCatalog {
  constructor(private readonly turnStore: TurnRepository) {}

  create(request: TurnRequest): Turn {
    const now = clockNow();
    const id = this.turnStore.nextId();
    const state: TurnState = {
      id,
      conversationId: request.conversationId ?? null,
      loopId: request.loopId ?? null,
      loopRoundId: request.loopRoundId ?? null,
      origin: request.origin,
      status: request.status ?? "queued",
      promptText: String(request.promptText ?? ""),
      promptFile: request.promptFile ?? null,
      promptName: request.promptName ?? null,
      name: request.name ?? null,
      dedupeId: request.dedupeId ?? null,
      botId: request.botId ?? null,
      channel: request.channel ?? null,
      thread: request.thread ?? null,
      replyTo: request.replyTo ?? null,
      messageId: request.messageId ?? null,
      rootText: String(request.rootText ?? request.promptText ?? ""),
      boundKey: request.boundKey ?? null,
      channelPost: request.channelPost ?? null,
      authorId: request.authorId ?? null,
      authorBotId: request.authorBotId ?? null,
      authorUsername: request.authorUsername ?? null,
      authorType: request.authorType ?? null,
      mentioned: request.mentioned ?? [],
      attachments: (request.attachments ?? []) as InboundAttachment[],
      noticeId: request.noticeId ?? null,
      noticeSent: false,
      createdAt: now,
      updatedAt: now,
      dueAt: request.dueAt ?? null,
      expiresAt: request.expiresAt ?? null,
      lateMs: request.lateMs ?? null,
      elapsedMs: null,
      attempts: 1,
      retryAt: null,
      emptyRetryAt: request.emptyRetryAt ?? null,
      waitFor: null,
      waitLoggedAt: null,
      errorCode: null,
      errorText: null,
      resultText: null,
      raw: null,
      noop: false,
      auto: request.auto ?? null,
      mergedInto: request.mergedInto ?? null,
      retriedBy: null,
      chain: request.chain ?? 0,
      agentSessionId: request.agentSessionId ?? null,
      instanceId: null,
      lease: null,
      startedAt: null,
      turnStartedAt: null,
      turnWaitingAt: null,
      waitingFirstFrame: false,
      activityOpen: null,
      activityAt: null,
      lastActivityAt: null,
      stallNotifiedAt: null,
      stallSilenceMs: null,
      stallReason: null,
      stallTool: null,
      stallRunningMs: null,
      stallCancelled: false,
      askDeclines: 0,
      askDeclinedAt: null,
      askRestart: false,
      loopNoticeAt: null,
      loopNoticeCount: 0,
      loopParkedAt: null,
      parkedRoundMinutes: null,
      cutoffAt: null,
      cutoffBasis: null,
      autoTerminated: null,
    };
    return this.turnStore.insert(new Turn(state));
  }

  save(turn: Turn): void {
    this.turnStore.save(turn);
  }

  byId(id: string): Turn | null {
    return this.turnStore.get(id);
  }

  byDedupe(dedupeId: string): Turn | null {
    return this.turnStore.byDedupe(dedupeId);
  }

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
  ): void {
    this.turnStore.addSteer(turnId, steer);
  }

  list(): Turn[] {
    return this.turnStore.list();
  }

  listNonFinished(): Turn[] {
    return this.turnStore.listNonFinished();
  }

  queued(): Turn[] {
    return this.turnStore.queued();
  }

  queuedCount(): number {
    return this.turnStore.queuedCount();
  }

  runningCount(): number {
    return this.turnStore.runningCount();
  }

  activeForConversation(conversationId: number): Turn | null {
    return this.turnStore.activeForConversation(conversationId);
  }

  activeForRound(roundId: number): Turn | null {
    return (
      this.turnStore
        .listNonFinished()
        .find((turn) => turn.state.loopRoundId === roundId && !isFinished(turn.state)) ?? null
    );
  }

  activeForLoop(loopId: string): Turn | null {
    return (
      this.turnStore
        .listNonFinished()
        .find((turn) => turn.state.loopId === loopId && turn.state.origin === "loop") ?? null
    );
  }

  latestForRound(roundId: number): Turn | null {
    return this.turnStore.latestForRound(roundId);
  }

  latestForConversation(conversationId: number): Turn | null {
    return this.turnStore.latestForConversation(conversationId);
  }

  busyCounts(): { running: number; queued: number; active: number } {
    let running = 0;
    let queued = 0;
    for (const turn of this.turnStore.listNonFinished()) {
      if (turn.state.status === "running") running += 1;
      else if (turn.state.status === "queued") queued += 1;
      else running += 1;
    }
    return { running, queued, active: running + queued };
  }

  finishedSince(atMs: number): number {
    return this.turnStore
      .list()
      .filter((turn) => isFinished(turn.state) && turn.state.updatedAt >= atMs).length;
  }

  busyCountsWithin(settleMs: number) {
    const counts = this.busyCounts();
    return { ...counts, fresh: this.finishedSince(clockNow() - settleMs) };
  }

  isBusyForConversation(conversationId: number): boolean {
    return Boolean(this.activeForConversation(conversationId));
  }

  retryingDue(nowMs: number): Turn[] {
    return this.turnStore.retryingDue(nowMs);
  }

  dropQueued(conversationId: number): string[] {
    const dropped: string[] = [];
    for (const turn of this.turnStore.queued()) {
      if (turn.state.conversationId !== conversationId) continue;
      turn.cancel({ error: "stopped", at: clockNow() });
      this.turnStore.save(turn);
      dropped.push(turn.id);
    }
    return dropped;
  }
}
