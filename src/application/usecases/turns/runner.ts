import { log } from "../../../shared/log.ts";
import { errorMessage } from "../../../shared/errors.ts";
import { ASK_DECLINE_LIMIT } from "../../../shared/consts.ts";
import { now as clockNow, type Timers } from "../../../shared/clock.ts";
import type { ExpandAttachments } from "../../ports/files.ts";
import { INTERACTION_REQUEST } from "../../../domain/turns/worker-kind.ts";
import type { InteractionRecord } from "../../ports/workers.ts";
import type { Prompts } from "./prompts.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnDeliveryFlow } from "./delivery-flow.ts";
import type { TurnEvents, RoundOutcome } from "./events.ts";
import type { TurnPreparer } from "./preparer.ts";
import type { TurnProgress } from "./progress.ts";
import type { WorkerEntry, WorkerPool, Outcome } from "./worker-pool.ts";
import { isConversationOrigin, isFinished, type Turn } from "../../../domain/turns/model.ts";

const DEFER_RETRY_MS = 30_000;
const NO_QUOTA_STOP = "rate_limit";

export class TurnRunner {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly conversations: ConversationService,
    private readonly workerPool: WorkerPool,
    private readonly turnPreparer: TurnPreparer,
    private readonly turnProgress: TurnProgress,
    private readonly turnDeliveryFlow: TurnDeliveryFlow,
    private readonly turnEvents: TurnEvents,
    private readonly prompts: Prompts,
    private readonly timers: Timers,
    private readonly readStartTicks: (pid: unknown) => string | null,
    private readonly expandAttachments: ExpandAttachments,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  private fresh(id: string): Turn | null {
    return this.turnCatalog.byId(id);
  }

  private async emitRoundOutcome(turn: Turn, result: RoundOutcome): Promise<void> {
    await this.turnEvents.emit("round-outcome", { turn, result });
  }

  async run(turnId: string): Promise<void> {
    const turn = this.fresh(turnId);
    if (!turn || isFinished(turn.state)) return;
    try {
      const prep = await this.turnPreparer.prepareConversationTurn(turn);
      let live = this.fresh(turnId);
      if (!live) return;
      const prompt = this.turnPreparer.promptForTurn(live, prep.reload, prep.full);
      if (!String(prompt ?? "").trim()) {
        this.appendLog({ event: "empty-prompt", turn: turn.id });
        const now = clockNow();
        const failed = live;
        failed.markFailed({
          at: now,
          errorCode: "E1001",
          errorText: "empty-prompt",
          raw: "empty-prompt",
        });
        this.turnCatalog.save(failed);
        await this.turnDeliveryFlow.finishWithoutDelivery(failed);
        return;
      }
      let entry: WorkerEntry;
      try {
        entry = await this.workerPool.acquire(live);
      } catch (error) {
        log("error", "rpc-handshake", errorMessage(error));
        const now = clockNow();
        const failed = this.fresh(turnId) ?? live;
        failed.markFailed({
          at: now,
          errorCode: "E2001",
          errorText: errorMessage(error),
          raw: errorMessage(error),
        });
        this.turnCatalog.save(failed);
        await this.turnDeliveryFlow.finishWithoutDelivery(failed);
        return;
      }
      const run = { text: "", stopReason: null as string | null, frames: 0 };
      let settle: ((value: Outcome) => void) | undefined;
      let settled = new Promise<Outcome>((resolve) => {
        settle = resolve;
      });
      entry.run = { ...run, settle, settled };
      entry.turnId = turnId;
      entry.handler = (record) => {
        if (record.type === "turn_settled") {
          const text = String(record.text ?? "");
          entry.run.text = text;
          entry.run.stopReason = record.stopReason ?? null;
          const liveTurn = this.fresh(turnId);
          if (liveTurn) {
            liveTurn.clearWaiting();
            this.turnCatalog.save(liveTurn);
          }
          this.appendLog({
            event: "turn-settled",
            turn: turnId,
            stopReason: entry.run.stopReason,
            via: record.via ?? null,
            promptId: record.promptId ?? null,
            chars: text.length,
            emptyRetry: Boolean(liveTurn?.state.emptyRetryAt),
          });
          if (entry.run.stopReason === "length")
            this.appendLog({ event: "answer-truncated", turn: turnId });
          settle!({
            aborted: Boolean(record.aborted) || this.fresh(turnId)?.state.status === "interrupted",
            stopReason: entry.run.stopReason,
          });
          return;
        }
        if (record.type === "turn_waiting") {
          const liveTurn = this.fresh(turnId);
          if (liveTurn && !isFinished(liveTurn.state)) {
            liveTurn.waitForFrame(clockNow());
            this.turnCatalog.save(liveTurn);
          }
          return;
        }
        if (record.type === "turn_start") {
          const liveTurn = this.fresh(turnId);
          if (liveTurn && liveTurn.state.waitingFirstFrame) {
            liveTurn.beginFrames(clockNow());
            this.turnCatalog.save(liveTurn);
          }
          return;
        }
        if (record.type === INTERACTION_REQUEST) {
          void this.noteInteractionRequest(turnId, entry, record).catch((error) =>
            log("warn", "ask-declined", errorMessage(error)),
          );
          return;
        }
        if (record.type === "tool_execution_start") {
          const liveTurn = this.fresh(turnId);
          if (!liveTurn) return;
          const now = clockNow();
          if (liveTurn.state.waitingFirstFrame) liveTurn.beginFrames(now);
          liveTurn.recordActivity(now, {
            name: record.toolName ?? null,
            startedAt: now,
            declaredMs: null,
            callIds: [record.toolCallId].filter(Boolean),
            head: String(record.args ?? "").slice(0, 120),
            tools: [],
          });
          this.turnCatalog.save(liveTurn);
          return;
        }
        if (record.type === "session_activity") {
          const liveTurn = this.fresh(turnId);
          if (!liveTurn) return;
          const now = clockNow();
          if (liveTurn.state.waitingFirstFrame) liveTurn.beginFrames(now);
          liveTurn.markProgress(now);
          this.turnCatalog.save(liveTurn);
          return;
        }
        if (record.type === "tool_execution_end") {
          const liveTurn = this.fresh(turnId);
          if (!liveTurn) return;
          liveTurn.recordActivity(clockNow(), null);
          this.turnCatalog.save(liveTurn);
          return;
        }
        if (
          record.type === "message_start" ||
          record.type === "message_update" ||
          record.type === "turn_end"
        ) {
          const liveTurn = this.fresh(turnId);
          if (!liveTurn) return;
          const now = clockNow();
          if (liveTurn.state.waitingFirstFrame) liveTurn.beginFrames(now);
          else liveTurn.markProgress(now);
          this.turnCatalog.save(liveTurn);
        }
      };
      const offExit = entry.worker.onExit(({ code, signal }) =>
        settle!({ exit: true, code, signal }),
      );
      live = this.fresh(turnId) ?? live;
      live.bindLease({
        pid: entry.worker.pid ?? null,
        startTicks:
          entry.worker.pid && this.readStartTicks ? this.readStartTicks(entry.worker.pid) : null,
        poolId: entry.worker.poolId ?? null,
        sessionId: entry.worker.acpSessionId ?? null,
        startedAt: clockNow(),
      });
      this.turnCatalog.save(live);

      let disposition = "started";
      try {
        const expanded = this.expandAttachments({
          prompt,
          attachments: live.state.attachments,
          includeText: false,
        });
        disposition = await entry.worker.prompt(expanded);
      } catch (error) {
        entry.handler = null;
        entry.turnId = null;
        offExit();
        this.workerPool.scheduleIdleClose(entry);
        if (this.isBusyError(error)) {
          this.deferTurn(turnId, errorMessage(error));
          return;
        }
        const now = clockNow();
        const current = this.fresh(turnId) ?? live;
        current.markFailed({
          at: now,
          errorCode: "E3001",
          errorText: errorMessage(error),
          raw: errorMessage(error),
        });
        this.turnCatalog.save(current);
        await this.turnDeliveryFlow.finishWithoutDelivery(current);
        return;
      }

      let outcome: Outcome = disposition === "handled" ? { handled: true } : await settled;
      while ((this.fresh(turnId)?.state.askRestart ?? false) && !outcome.handled) {
        const current = this.fresh(turnId);
        if (!current) break;
        current.clearAskRestart(clockNow());
        this.turnCatalog.save(current);
        entry.run.text = "";
        entry.run.stopReason = null;
        settled = new Promise<Outcome>((resolve) => {
          settle = resolve;
        });
        entry.run.settle = settle;
        try {
          await entry.worker.prompt({ text: this.prompts.message("ask-unavailable.md") });
          outcome = await settled;
        } catch (error) {
          log("warn", "ask-restart", errorMessage(error));
          break;
        }
      }
      const currentAfter = this.fresh(turnId);
      if (
        !entry.run.text &&
        !outcome.exit &&
        !outcome.handled &&
        !outcome.aborted &&
        currentAfter &&
        isConversationOrigin(currentAfter.state.origin) &&
        currentAfter.state.origin !== "loop" &&
        !currentAfter.state.emptyRetryAt &&
        (entry.run.stopReason ?? outcome.stopReason) !== NO_QUOTA_STOP
      ) {
        const probed = await this.workerPool.probe(entry);
        if (probed.kind === "idle" && probed.pending === 0) {
          const liveTurn = this.fresh(turnId);
          if (liveTurn) {
            liveTurn.markEmptyRetry(clockNow());
            this.turnCatalog.save(liveTurn);
            entry.run.text = "";
            entry.run.stopReason = null;
            settled = new Promise<Outcome>((resolve) => {
              settle = resolve;
            });
            entry.run.settle = settle;
            try {
              await entry.worker.prompt({ text: this.prompts.message("empty-retry.md") });
              outcome = await settled;
            } catch (error) {
              log("warn", "empty-retry", errorMessage(error));
            }
          }
        }
      }
      entry.handler = null;
      entry.turnId = null;
      offExit();
      this.workerPool.scheduleIdleClose(entry);
      this.releaseWaitingTurns(entry);
      const stopReason = entry.run.stopReason ?? outcome.stopReason ?? null;
      const liveTurn = this.fresh(turnId);
      if (!liveTurn) return;
      if (isFinished(liveTurn.state)) {
        await this.turnDeliveryFlow.finishWithoutDelivery(liveTurn);
        return;
      }
      const now = clockNow();
      if (outcome.handled) {
        liveTurn.markHandled(now);
        this.turnCatalog.save(liveTurn);
        await this.turnProgress.clear(liveTurn.state);
        if (liveTurn.state.loopRoundId != null) {
          await this.emitRoundOutcome(liveTurn, {
            delivered: false,
            noop: true,
            messageId: null,
            channel: null,
          });
        }
        await this.turnDeliveryFlow.finishWithoutDelivery(liveTurn);
        return;
      }
      if (outcome.exit) {
        const tail = entry.worker.stderrTail().trim().split("\n").slice(-10).join("\n");
        liveTurn.markFailed({
          at: now,
          errorCode: "E2002",
          errorText: "process exited",
          raw: tail || null,
        });
        this.turnCatalog.save(liveTurn);
        await this.turnDeliveryFlow.finishWithoutDelivery(liveTurn);
        return;
      }
      if (outcome.aborted || stopReason === "error") {
        liveTurn.markFailed({
          at: now,
          errorCode: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          errorText: stopReason ?? "aborted",
          raw: entry.run.text || `stop=${stopReason ?? "aborted"}`,
        });
        this.turnCatalog.save(liveTurn);
        await this.turnDeliveryFlow.finishWithoutDelivery(liveTurn);
        return;
      }
      if (!entry.run.text) {
        if (liveTurn.state.origin === "loop" && stopReason !== NO_QUOTA_STOP) {
          liveTurn.markAnswered(now, "", null);
          this.turnCatalog.save(liveTurn);
          await this.turnDeliveryFlow.deliverTurn(liveTurn, "");
          return;
        }
        liveTurn.markFailed({
          at: now,
          errorCode: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          errorText: stopReason ?? "stop",
          raw: `stop=${stopReason ?? "stop"}`,
        });
        this.turnCatalog.save(liveTurn);
        await this.turnDeliveryFlow.finishWithoutDelivery(liveTurn);
        return;
      }
      liveTurn.markAnswered(now, entry.run.text, entry.run.text);
      this.turnCatalog.save(liveTurn);
      await this.turnDeliveryFlow.deliverTurn(liveTurn, entry.run.text);
    } catch (error) {
      log("error", "execute", errorMessage(error));
      const current = this.fresh(turnId);
      if (current && !isFinished(current.state)) {
        current.markFailed({
          at: clockNow(),
          errorCode: "E2001",
          errorText: errorMessage(error),
        });
        this.turnCatalog.save(current);
        await this.turnDeliveryFlow.finishWithoutDelivery(current);
      }
    }
  }

  private releaseWaitingTurns(entry: WorkerEntry): void {
    const turns = this.turnCatalog.queued();
    for (const turn of turns) {
      if (turn.state.waitFor !== "settled") continue;
      if (
        (entry.conversationId != null && turn.state.conversationId === entry.conversationId) ||
        (entry.loopRoundId != null && turn.state.loopRoundId === entry.loopRoundId)
      ) {
        turn.state.waitFor = null;
        this.turnCatalog.save(turn);
      }
    }
    this.turnEvents.requestDrain();
  }

  private isBusyError(error: unknown): boolean {
    return /already processing|rpc-timeout prompt/i.test(errorMessage(error));
  }

  private deferTurn(turnId: string, error: string): void {
    const turn = this.fresh(turnId);
    if (!turn) return;
    const now = clockNow();
    turn.defer({ retryAt: now + DEFER_RETRY_MS, at: now });
    turn.state.errorText = error;
    this.turnCatalog.save(turn);
    if (turn.state.conversationId != null)
      this.conversations.setActiveTurn(turn.state.conversationId, null);
    this.appendLog({
      event: "deferred",
      turn: turn.id,
      attempts: turn.state.attempts,
      retryAt: turn.state.retryAt,
    });
    const timer = this.timers.setTimeout(() => this.turnEvents.requestDrain(), DEFER_RETRY_MS);
    timer.unref?.();
  }

  async noteInteractionRequest(
    turnId: string,
    entry: WorkerEntry,
    record: InteractionRecord,
  ): Promise<void> {
    const turn = this.fresh(turnId);
    if (!turn) return;
    const now = clockNow();
    const n = turn.recordAskDecline(now);
    this.turnCatalog.save(turn);
    let steered: string | null = null;
    if (n >= ASK_DECLINE_LIMIT) {
      this.appendLog({ event: "ask-limit", turn: turnId, n });
      try {
        await entry.worker.abort?.();
      } catch (error) {
        log("warn", "ask-abort", errorMessage(error));
      }
    } else if (entry.worker.steerMode === "native") {
      try {
        steered =
          (await entry.worker.steer({ text: this.prompts.message("ask-unavailable.md") })) ?? null;
      } catch (error) {
        log("warn", "ask-steer", errorMessage(error));
      }
    } else {
      turn.requestAskRestart();
      this.turnCatalog.save(turn);
      try {
        await entry.worker.abort?.();
      } catch (error) {
        log("warn", "ask-abort", errorMessage(error));
      }
    }
    this.appendLog({
      event: "ask-declined",
      turn: turnId,
      harness: entry.worker.kind ?? null,
      method: record.method ?? null,
      toolCallId: record.toolCallId ?? null,
      outcome: record.declinedWith ?? null,
      steer: steered,
      restart: turn.state.askRestart === true,
      n,
    });
  }
}
