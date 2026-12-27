import type { ConversationActor } from "./conversation-actor.ts";
import type { ActorEvent } from "./actor-events.ts";
import type { JobRecord, TurnInbound } from "../contracts/runtime.ts";
import type { JobStore } from "../contracts/runtime.ts";
import type { RoundLoop } from "../../domain/loops/types.ts";
import type { Timers } from "../contracts/clock.ts";

export interface ActorSupervisorDeps {
  create(key: string): ConversationActor;
  jobs: Pick<JobStore, "get">;
  maxActors?: number;
  kill?: (pid: number, signal?: NodeJS.Signals) => void;
  probeAlive?: (pid: unknown) => boolean;
  timers?: Timers;
  now?: () => number;
  stallGraceMs?: number;
  log?: (level: string, ...args: unknown[]) => void;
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

  peek(key: string): ConversationActor | undefined {
    return this.actors.get(key);
  }

  workerFor(key: string) {
    return this.actors.get(key)?.state.workerFor(key);
  }

  loopFor(job: JobRecord): RoundLoop | null {
    return this.actors.get(job.key)?.state.loopFor(job.id) ?? job.loop ?? null;
  }

  rememberLoop(job: JobRecord, loop: RoundLoop): void {
    this.actorFor(job.key).state.setLoop(job.id, loop);
  }

  clearLoop(job: JobRecord): void {
    this.actors.get(job.key)?.state.clearLoop(job.id);
  }

  rememberText(key: string, text: string): void {
    this.actorFor(key).state.rememberText(key, text);
  }

  lastTextFor(key: string): string | undefined {
    return this.actors.get(key)?.state.lastTextFor(key);
  }

  isKeyRunning(key: string): boolean {
    return (this.actors.get(key)?.runningCount() ?? 0) > 0;
  }

  isJobRunning(jobId: string): boolean {
    for (const actor of this.actors.values()) if (actor.state.hasRunning(jobId)) return true;
    return false;
  }

  runningCount(): number {
    let count = 0;
    for (const actor of this.actors.values()) count += actor.runningCount();
    return count;
  }

  keys(): string[] {
    return [...this.actors.keys()];
  }

  startJob(job: JobRecord): void {
    this.actorFor(job.key).startJob(job);
  }

  steerIntoRunning(
    inbound: TurnInbound,
    kind: Parameters<ConversationActor["steerIntoRunning"]>[1],
  ) {
    const actor = this.actors.get(inbound.key);
    return actor ? actor.steerIntoRunning(inbound, kind) : Promise.resolve(null);
  }

  idleKeys(): string[] {
    const idle: string[] = [];
    for (const [key, actor] of this.actors) if (actor.pending === 0) idle.push(key);
    return idle;
  }

  drop(key: string): boolean {
    const actor = this.actors.get(key);
    if (!actor) return false;
    actor.close();
    return this.actors.delete(key);
  }

  shutdownIdle(): number {
    let closed = 0;
    for (const [key, actor] of [...this.actors]) {
      if (actor.pending !== 0 || actor.runningCount() > 0) continue;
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

  cancel(key: string): boolean {
    const actor = this.actors.get(key);
    return actor ? actor.stop.cancel(key) : false;
  }

  cancelJob(input?: { job?: string | null }) {
    const job = input?.job ? this.deps.jobs.get(String(input.job)) : null;
    if (!job) return Promise.resolve({ rejected: "unknown" });
    return this.actorFor(job.key).stop.cancelJob(input);
  }

  restartJob(input?: { job?: string | null; text?: string }) {
    const job = input?.job ? this.deps.jobs.get(String(input.job)) : null;
    if (!job) return Promise.resolve({ rejected: "unknown" });
    return this.actorFor(job.key).stop.restartJob(input);
  }

  finishStalled(input: { key: string; action: string; text?: string }) {
    return this.actorFor(input.key).stop.finishStalled(input);
  }

  spawnSuccessor(base: JobRecord, key: string, text: string): JobRecord {
    return this.actorFor(key).stop.spawnSuccessor(base, key, text);
  }

  terminate(key: string, code: string, job: JobRecord | null) {
    const actor = this.actors.get(key);
    if (!actor) return Promise.resolve("absent");
    return actor.stop.terminate(key, code, job);
  }

  interrupt(job: JobRecord, opts?: { notice?: boolean }) {
    return this.actorFor(job.key).stop.interrupt(job, opts);
  }

  async reapWorker(pid: unknown): Promise<string> {
    const target = Number(pid);
    const probeAlive = this.deps.probeAlive;
    const kill = this.deps.kill;
    const timers = this.deps.timers;
    const now = this.deps.now;
    const log = this.deps.log;
    if (!probeAlive || !kill || !timers || !now) return "absent";
    if (!target || !probeAlive(target)) return "absent";
    try {
      kill(-target, "SIGTERM");
    } catch {
      return "absent";
    }
    const deadline = now() + (this.deps.stallGraceMs ?? 5_000);
    while (probeAlive(target) && now() < deadline) {
      const wait = Promise.withResolvers<void>();
      timers.setTimeout(wait.resolve, 50);
      await wait.promise;
    }
    if (!probeAlive(target)) return "soft";
    try {
      kill(-target, "SIGKILL");
    } catch {
      log?.("warn", "reap-worker", String(target));
    }
    return "hard";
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
      if (actor.pending === 0 && actor.runningCount() === 0) {
        actor.close();
        this.actors.delete(key);
        return;
      }
    }
  }
}
