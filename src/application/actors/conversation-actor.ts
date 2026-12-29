import { isFinished } from "../../domain/jobs/model.ts";
import type { JobRecord, TurnInbound } from "../contracts/runtime.ts";
import type { JobAggregateShape } from "../../domain/jobs/entity.ts";
import { transitionTurn } from "../../domain/jobs/turn-machine.ts";
import type { TurnEffect, TurnEvent, TurnFacts } from "../../domain/jobs/turn-machine.ts";
import type { Clock, TimerHandle, Timers } from "../contracts/clock.ts";
import type { JobStore } from "../contracts/runtime.ts";
import { parseAt } from "../../domain/shared/time.ts";
import type { ActorEvent } from "./actor-events.ts";
import { ActorMailbox } from "./actor-mailbox.ts";
import type { ActorState } from "./actor-state.ts";
import type { ActorTurnOps } from "./inbound-accept.ts";
import type { TurnStopOps } from "./turn-stop.ts";

export interface EffectSink {
  execute(job: JobAggregateShape, effects: TurnEffect[]): Promise<TurnEvent[]>;
}

export interface ConversationActorDeps {
  state: ActorState;
  jobs: Pick<JobStore, "get" | "save" | "latestForKey">;
  turn: ActorTurnOps;
  stop: TurnStopOps;
  facts: (job: JobAggregateShape) => TurnFacts;
  observe?: (job: JobAggregateShape) => Promise<void> | void;
  clock: Clock;
  timers: Timers;
  effects: EffectSink;
  instanceId: string;
  clearProgress?: (job: JobRecord) => Promise<void> | void;
}

type MailItem =
  | { kind: "accept"; inbound: TurnInbound }
  | { kind: "event"; event: ActorEvent; inbound: null; jobId: string | null };

export class ConversationActor {
  readonly state: ActorState;
  private readonly mailbox = new ActorMailbox<MailItem>();
  private activeJobId: string | null = null;
  private readonly timers = new Map<string, TimerHandle>();

  constructor(
    private readonly key: string,
    private readonly deps: ConversationActorDeps,
  ) {
    this.state = deps.state;
  }

  send(event: ActorEvent, inbound: null = null): Promise<void> {
    return this.mailbox.enqueue({ kind: "event", event, inbound, jobId: null }, (item) =>
      this.handleEvent(item),
    );
  }

  sendForJob(jobId: string, event: ActorEvent): Promise<void> {
    return this.mailbox.enqueue(
      { kind: "event", event, inbound: null, jobId: String(jobId) },
      (item) => this.handleEvent(item),
    );
  }

  accept(inbound: TurnInbound): Promise<string> {
    return this.mailbox.enqueue({ kind: "accept", inbound }, async (item) => {
      if (item.kind !== "accept") return "";
      return this.deps.turn.handle(item.inbound);
    });
  }

  startJob(job: JobRecord): void {
    this.state.markRunning(job.id);
    void this.sendForJob(job.id, {
      type: "worker-started",
      instanceId: this.deps.instanceId,
      startedAt: this.deps.clock.now(),
    });
  }

  steerIntoRunning(inbound: TurnInbound, kind: Parameters<ActorTurnOps["steerIntoRunning"]>[1]) {
    return this.deps.turn.steerIntoRunning(inbound, kind);
  }

  get stop(): TurnStopOps {
    return this.deps.stop;
  }

  get turn(): ActorTurnOps {
    return this.deps.turn;
  }

  get pending(): number {
    return this.mailbox.depth;
  }

  async clearProgress(job: JobRecord): Promise<void> {
    await this.deps.clearProgress?.(job);
  }

  runningCount(): number {
    return this.state.runningCount();
  }

  idle(): Promise<void> {
    return this.mailbox.idle();
  }

  close(): void {
    for (const handle of this.timers.values()) this.deps.timers.clearTimeout(handle);
    this.timers.clear();
    for (const worker of this.state.workerValues()) void worker.close().catch(() => {});
    this.state.closeAll(this.deps.timers);
    this.state.dropAllWorkers();
    const handle = this.state.stallTimerFor(this.key);
    if (handle) this.deps.timers.clearInterval(handle);
  }

  private async handleEvent(item: MailItem): Promise<void> {
    if (item.kind !== "event") return;
    const event = item.event;
    const pinned = item.jobId ? this.deps.jobs.get(item.jobId) : null;
    const current = this.activeJobId ? this.deps.jobs.get(this.activeJobId) : null;
    const job = pinned ?? current ?? this.deps.jobs.latestForKey(this.key);
    if (!job) return;
    const { job: next, effects } = transitionTurn(job, event, this.deps.facts(job));
    this.deps.jobs.save(next);
    let state = next;
    const pending = await this.deps.effects.execute(next, effects);
    this.syncTimers(state);
    await this.deps.observe?.(state);
    while (pending.length > 0) {
      const followUp = pending.shift();
      if (!followUp) continue;
      const fresh = this.deps.jobs.get(String(state.id)) ?? state;
      const stepped = transitionTurn(fresh, followUp, this.deps.facts(fresh));
      this.deps.jobs.save(stepped.job);
      state = stepped.job;
      const more = await this.deps.effects.execute(state, stepped.effects);
      pending.push(...more);
      this.syncTimers(state);
      await this.deps.observe?.(state);
    }
    this.activeJobId = isFinished(state) ? null : String(state.id);
  }

  private syncTimers(job: JobAggregateShape): void {
    const id = String(job.id);
    const existing = this.timers.get(id);
    if (existing) {
      this.deps.timers.clearTimeout(existing);
      this.timers.delete(id);
    }
    const dueAt = job.status === "retrying" ? parseAt(job.deliveryRetryAt) : parseAt(job.dueAt);
    if (dueAt == null || (job.status !== "retrying" && job.status !== "scheduled")) return;
    const delay = Math.max(0, dueAt - this.deps.clock.now());
    const handle = this.deps.timers.setTimeout(() => {
      this.timers.delete(id);
      void this.sendForJob(id, { type: "timer" });
    }, delay);
    handle.unref?.();
    this.timers.set(id, handle);
  }
}
