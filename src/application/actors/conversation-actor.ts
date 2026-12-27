import { isFinished } from "../../domain/jobs/model.ts";
import type { Inbound } from "../../domain/jobs/types.ts";
import type { JobAggregateShape } from "../../domain/jobs/entity.ts";
import { transitionTurn } from "../../domain/jobs/turn-machine.ts";
import type { TurnEffect, TurnEvent, TurnFacts } from "../../domain/jobs/turn-machine.ts";
import type { Clock, TimerHandle, Timers } from "../contracts/clock.ts";
import type { JobStore, TurnInbound } from "../contracts/runtime.ts";
import { parseAt } from "../../domain/shared/time.ts";
import type { ActorEvent } from "./actor-events.ts";
import { ActorMailbox } from "./actor-mailbox.ts";

export interface EffectSink {
  execute(job: JobAggregateShape, effects: TurnEffect[]): Promise<TurnEvent[]>;
}

export interface ConversationActorDeps {
  jobs: Pick<JobStore, "get" | "save" | "latestForKey">;
  createInbound?: (inbound: Inbound) => JobAggregateShape | null;
  facts?: (job: JobAggregateShape) => TurnFacts;
  acceptInboundPolicy?: (inbound: TurnInbound) => Promise<string>;
  observe?: (job: JobAggregateShape) => Promise<void> | void;
  clock: Clock;
  timers: Timers;
  effects: EffectSink;
}

export class ConversationActor {
  private readonly mailbox = new ActorMailbox<{
    event: ActorEvent;
    inbound: Inbound | null;
    raw: TurnInbound | null;
    jobId: string | null;
  }>();
  private activeJobId: string | null = null;
  private readonly timers = new Map<string, TimerHandle>();

  constructor(
    private readonly key: string,
    private readonly deps: ConversationActorDeps,
  ) {}

  send(event: ActorEvent, inbound: Inbound | null = null): Promise<void> {
    return this.sendWithJobId(event, inbound, null);
  }

  sendForJob(jobId: string, event: ActorEvent): Promise<void> {
    return this.sendWithJobId(event, null, String(jobId));
  }

  private sendWithJobId(
    event: ActorEvent,
    inbound: Inbound | null,
    jobId: string | null,
  ): Promise<void> {
    return this.mailbox.enqueue({ event, inbound, raw: null, jobId }, (item) =>
      this.handle(item.event, item.inbound, item.jobId),
    );
  }

  accept(inbound: TurnInbound): Promise<string> {
    const policy = this.deps.acceptInboundPolicy;
    if (!policy) throw new Error("accept-inbound-policy-missing");
    return this.mailbox.enqueue(
      { event: { type: "inbound" }, inbound: null, raw: inbound, jobId: null },
      () => policy(inbound),
    );
  }

  get pending(): number {
    return this.mailbox.depth;
  }

  idle(): Promise<void> {
    return this.mailbox.idle();
  }

  close(): void {
    for (const handle of this.timers.values()) this.deps.timers.clearTimeout(handle);
    this.timers.clear();
  }

  private async handle(
    event: ActorEvent,
    inbound: Inbound | null,
    jobId: string | null,
  ): Promise<void> {
    const pinned = jobId ? this.deps.jobs.get(jobId) : null;
    const current = this.activeJobId ? this.deps.jobs.get(this.activeJobId) : null;
    let job = pinned ?? current ?? this.deps.jobs.latestForKey(this.key);
    if (!job) {
      if (event.type !== "inbound" || !inbound) return;
      if (!this.deps.createInbound) throw new Error("create-inbound-missing");
      const created = this.deps.createInbound(inbound);
      if (!created) return;
      job = created;
    }
    if (!this.deps.facts) throw new Error("actor-facts-missing");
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
      void this.send({ type: "timer" });
    }, delay);
    handle.unref?.();
    this.timers.set(id, handle);
  }
}
