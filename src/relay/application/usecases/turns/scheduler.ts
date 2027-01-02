import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { isFinished } from "../../../domain/turns/model.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnEvents } from "./events.ts";
import type { TurnRunner } from "./runner.ts";
import type { TurnSettings } from "../../../domain/turns/settings.ts";
import type { WorkerPool } from "./worker-pool.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class TurnScheduler {
  private readonly running = new Map<string, Promise<unknown>>();
  private drainPromise: Promise<void> | null = null;
  private drainRequested = false;

  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly conversations: ConversationService,
    private readonly workerPool: WorkerPool,
    private readonly turnRunner: TurnRunner,
    private readonly turnEvents: TurnEvents,
    private readonly turnSettings: TurnSettings,
    private readonly instanceId: string,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {
    this.turnEvents.on("drain", () => this.requestDrain());
  }

  requestDrain(): void {
    if (this.drainPromise) {
      this.drainRequested = true;
      return;
    }
    this.drainPromise = this.drain()
      .catch((error) => log("error", "drain", errorMessage(error)))
      .finally(() => {
        this.drainPromise = null;
        if (this.drainRequested) {
          this.drainRequested = false;
          this.requestDrain();
        }
      });
  }

  async drain(): Promise<void> {
    const now = clockNow();
    const queued = this.turnCatalog.queued();
    for (const turn of queued) {
      if (isFinished(turn.state)) continue;
      if (turn.state.retryAt != null && turn.state.retryAt > now) continue;
      if (this.running.size + this.turnCatalog.runningCount() >= this.turnSettings.maxWorkers)
        break;
      if (turn.state.conversationId != null) {
        const active = this.turnCatalog.activeForConversation(turn.state.conversationId);
        if (active && active.id !== turn.id) continue;
      }
      if (turn.state.loopRoundId != null) {
        const active = this.turnCatalog.activeForRound(turn.state.loopRoundId);
        if (active && active.id !== turn.id) continue;
      }
      if (turn.state.waitFor === "settled") {
        const entry = this.workerPool.get(this.workerPool.workerKeyFor(turn.state));
        if (entry && !entry.worker.exited()) {
          const probed = await this.workerPool.probe(entry);
          if (probed.kind === "busy" || probed.pending > 0) continue;
          turn.state.waitFor = null;
        }
      }
      const live = this.turnCatalog.byId(turn.id);
      if (!live || live.state.status !== "queued") continue;
      live.start({ instanceId: this.instanceId, startedAt: now, at: now });
      live.markRunningStart(now, now);
      this.turnCatalog.save(live);
      if (live.state.conversationId != null) {
        const conversation = this.conversations.byId(live.state.conversationId);
        if (conversation && !conversation.agentSessionId && live.state.agentSessionId) {
          this.conversations.adoptSession(conversation.id, live.state.agentSessionId);
        }
        this.conversations.setActiveTurn(conversation?.id ?? live.state.conversationId, live.id);
      }
      this.appendLog({
        event: "dispatch",
        turn: live.id,
        conversation: live.state.conversationId,
        origin: live.state.origin,
      });
      const promise = this.turnRunner.run(live.id).finally(() => {
        this.running.delete(live.id);
        this.turnEvents.requestDrain();
      });
      this.running.set(live.id, promise);
    }
  }
}
