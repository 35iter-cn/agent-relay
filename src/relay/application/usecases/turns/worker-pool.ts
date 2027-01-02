import type { TimerHandle, Timers } from "../../../../shared/clock.ts";
import type { SlackWorkspace } from "../../ports/slack.ts";
import type {
  InteractionRecord,
  SpawnFn,
  WorkerFactory,
  WorkerHandle,
} from "../../ports/workers.ts";
import { workerKindFromBin } from "../../../domain/turns/worker-kind.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { Turn } from "../../../domain/turns/model.ts";
import type { TurnSettings } from "../../../domain/turns/settings.ts";
import type { TurnOrphanFlow } from "./orphan-flow.ts";

export interface Outcome {
  handled?: boolean;
  exit?: boolean;
  code?: number | null;
  signal?: string | null;
  aborted?: boolean;
  stopReason?: string | null;
}

export interface WorkerEntry {
  key: string;
  worker: WorkerHandle;
  conversationId: number | null;
  loopRoundId: number | null;
  botId: string | null;
  session: string;
  channel: string | null;
  thread: string | null;
  handler: ((record: InteractionRecord) => void) | null;
  turnId: string | null;
  run: {
    text: string;
    stopReason: string | null;
    frames: number;
    settle?: (outcome: Outcome) => void;
    settled?: Promise<Outcome>;
  };
  orphanTurnId: string | null;
  orphanText: string;
  offEvent: () => void;
  idleTimer?: TimerHandle;
}

export class WorkerPool {
  private readonly workers = new Map<string, WorkerEntry>();

  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly conversations: ConversationService,
    private readonly slackWorkspace: SlackWorkspace,
    private readonly workerFactoryForKind: (kind: string) => WorkerFactory,
    private readonly turnSettings: TurnSettings,
    private readonly timers: Timers,
    private readonly spawn: SpawnFn,
    private readonly workerEnv: () => Record<string, string>,
    private readonly turnOrphanFlow: TurnOrphanFlow,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  workerKeyFor(input: {
    conversationId: number | null;
    loopRoundId: number | null;
    id: string;
  }): string {
    if (input.conversationId != null) return `conversation:${input.conversationId}`;
    if (input.loopRoundId != null) return `round:${input.loopRoundId}`;
    return `turn:${input.id}`;
  }

  get(key: string): WorkerEntry | null {
    return this.workers.get(key) ?? null;
  }

  entryForConversation(conversationId: number): WorkerEntry | null {
    return this.workers.get(`conversation:${conversationId}`) ?? null;
  }

  async probe(entry: WorkerEntry): Promise<{ kind: string; pending: number }> {
    if (!entry.worker || entry.worker.exited()) return { kind: "absent", pending: 0 };
    let snapshot = null;
    try {
      snapshot = await entry.worker.state({ timeoutMs: 2_000 });
    } catch {
      snapshot = null;
    }
    if (!snapshot) return { kind: "stale", pending: 0 };
    if (snapshot.isStreaming) return { kind: "busy", pending: 0 };
    return { kind: "idle", pending: Number(snapshot.pendingMessageCount ?? 0) };
  }

  drop(key: string): void {
    const entry = this.workers.get(key);
    if (!entry) return;
    if (entry.idleTimer) this.timers.clearTimeout(entry.idleTimer);
    try {
      entry.offEvent();
    } catch {}
    this.workers.delete(key);
  }

  async acquire(turn: Turn): Promise<WorkerEntry> {
    const key = this.workerKeyFor(turn.state);
    const existing = this.workers.get(key);
    if (existing && !existing.worker.exited()) return existing;
    if (existing) this.drop(key);
    const conversation =
      turn.state.conversationId != null ? this.conversations.byId(turn.state.conversationId) : null;
    const botId = turn.state.botId ?? "pi";
    const bot = this.slackWorkspace.bots[botId] ?? Object.values(this.slackWorkspace.bots)[0];
    const bin = bot?.agent ?? this.slackWorkspace.piBin;
    const kind = workerKindFromBin(bin);
    const resumeSessionId = conversation?.agentSessionId ?? turn.state.agentSessionId ?? null;
    const session = conversation
      ? conversation.workerSession()
      : `round:${turn.state.loopRoundId ?? turn.id}`;
    const factory = this.workerFactoryForKind(kind);
    const created = factory({
      bin,
      session,
      cwd: this.turnSettings.cwd,
      env: this.workerEnv(),
      botId,
      deps: { ...(this.spawn ? { spawn: this.spawn } : {}) },
      idleMs: this.turnSettings.workerIdleMs,
      ...(resumeSessionId ? { resumeSessionId } : {}),
    });
    const entry: WorkerEntry = {
      key,
      worker: created,
      conversationId: turn.state.conversationId,
      loopRoundId: turn.state.loopRoundId,
      botId: turn.state.botId,
      session,
      channel: turn.state.channel,
      thread: turn.state.thread,
      handler: null,
      turnId: null,
      run: { text: "", stopReason: null, frames: 0 },
      orphanTurnId: null,
      orphanText: "",
      offEvent: () => {},
    };
    const offEvent = created.onEvent((record) => {
      this.onWorkerEvent(entry, record);
    });
    entry.offEvent = offEvent;
    this.workers.set(key, entry);
    const snapshot = await created.state();
    const reportedId = snapshot?.sessionId ?? null;
    if (reportedId) {
      if (turn.state.conversationId != null)
        this.conversations.adoptSession(turn.state.conversationId, reportedId);
      const live = this.turnCatalog.byId(turn.id);
      if (live && live.state.agentSessionId !== reportedId) {
        live.state.agentSessionId = reportedId;
        this.turnCatalog.save(live);
      }
      this.appendLog({
        event: reportedId === resumeSessionId ? "pi-session" : "pi-session-adopted",
        turn: turn.id,
        session: reportedId,
      });
    }
    return entry;
  }

  private onWorkerEvent(entry: WorkerEntry, record: InteractionRecord): void {
    if (entry.handler) {
      entry.handler(record);
      return;
    }
    this.turnOrphanFlow.onOrphanEvent(entry, record);
  }

  scheduleIdleClose(entry: WorkerEntry): void {
    if (entry.idleTimer) this.timers.clearTimeout(entry.idleTimer);
    const idleMs = this.turnSettings.workerIdleMs;
    entry.idleTimer = this.timers.setTimeout(() => {
      if (entry.handler || entry.worker.exited()) return;
      void entry.worker.close().catch(() => {});
      this.drop(entry.key);
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  async shutdown(): Promise<void> {
    for (const entry of this.workers.values()) {
      if (entry.idleTimer) this.timers.clearTimeout(entry.idleTimer);
      try {
        await entry.worker.close();
      } catch {}
      try {
        entry.offEvent();
      } catch {}
    }
    this.workers.clear();
  }
}
