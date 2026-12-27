import type { ConversationActor } from "./conversation-actor.ts";
import type { ActorEvent } from "./actor-events.ts";
import type { TurnInbound } from "../contracts/runtime.ts";

export interface ActorSupervisorDeps {
  create(key: string): ConversationActor;
  maxActors?: number;
}

export class ActorSupervisor {
  private readonly actors = new Map<string, ConversationActor>();

  constructor(private readonly deps: ActorSupervisorDeps) {}

  get size(): number {
    return this.actors.size;
  }

  send(key: string, event: ActorEvent): Promise<void> {
    return this.actorFor(key).send(event);
  }

  sendForJob(jobId: string, key: string, event: ActorEvent): Promise<void> {
    return this.actorFor(key).sendForJob(jobId, event);
  }

  accept(key: string, inbound: TurnInbound): Promise<string> {
    return this.actorFor(key).accept(inbound);
  }

  idleKeys(): string[] {
    const idle: string[] = [];
    for (const [key, actor] of this.actors) if (actor.pending === 0) idle.push(key);
    return idle;
  }

  drop(key: string): boolean {
    return this.actors.delete(key);
  }

  shutdownIdle(): number {
    let closed = 0;
    for (const [key, actor] of [...this.actors]) {
      if (actor.pending !== 0) continue;
      actor.close();
      this.actors.delete(key);
      closed += 1;
    }
    return closed;
  }

  async recover(
    jobs: { id: string; key: string }[],
    eventOf: (job: { id: string }) => ActorEvent,
  ): Promise<number> {
    let routed = 0;
    for (const job of jobs) {
      await this.send(job.key, eventOf(job));
      routed += 1;
    }
    return routed;
  }

  private actorFor(key: string): ConversationActor {
    const hit = this.actors.get(key);
    if (hit) return hit;
    this.evictIfNeeded();
    const actor = this.deps.create(key);
    this.actors.set(key, actor);
    return actor;
  }

  private evictIfNeeded(): void {
    const max = this.deps.maxActors ?? Number.POSITIVE_INFINITY;
    if (this.actors.size < max) return;
    for (const [key, actor] of this.actors) {
      if (actor.pending === 0) {
        this.actors.delete(key);
        return;
      }
    }
  }
}
