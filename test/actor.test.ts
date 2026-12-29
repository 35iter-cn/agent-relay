import { test } from "node:test";
import assert from "node:assert/strict";
import type { Timers } from "../src/application/contracts/clock.ts";
import { ConversationActor } from "../src/application/actors/conversation-actor.ts";
import type {
  ConversationActorDeps,
  EffectSink,
} from "../src/application/actors/conversation-actor.ts";
import { ActorEffects } from "../src/application/actors/actor-effects.ts";
import type { EffectHandlerMap } from "../src/application/actors/actor-effects.ts";
import { ActorSupervisor } from "../src/application/actors/actor-supervisor.ts";
import { ActorState } from "../src/application/actors/actor-state.ts";
import { turnEffects } from "../src/application/actors/turn-effects.ts";
import type { TurnEffectPorts } from "../src/application/actors/turn-effects.ts";
import type { ActorTurnOps } from "../src/application/actors/inbound-accept.ts";
import type { TurnStopOps } from "../src/application/actors/turn-stop.ts";
import type { JobAggregateShape } from "../src/domain/jobs/entity.ts";
import type { TurnEffect } from "../src/domain/jobs/turn-machine.ts";
import { isoAt } from "../src/domain/shared/time.ts";
import type { AddressRepository } from "../src/application/contracts/persistence.ts";

const NOW = 1_000;

type Stored = Record<string, unknown> & { id: string; key: string; status: string };

function fakeAddresses(): AddressRepository {
  return {
    addressSlot: (key: string) => key,
    addressOfJob: () => null,
    jobAddress: () => null,
    addressBusy: () => false,
    roundIdFor: () => null,
  };
}

function fakeJobs(seed: Stored[]) {
  const rows = new Map<string, Stored>();
  for (const row of seed) rows.set(String(row.id), { ...row });
  return {
    get(id: string) {
      const row = rows.get(String(id));
      return row ? ({ ...row } as unknown as JobAggregateShape) : null;
    },
    save(job: Stored) {
      rows.set(String(job.id), { ...job });
      return 1;
    },
    latestForKey(key: string) {
      let hit: Stored | null = null;
      for (const row of rows.values()) if (row.key === key) hit = row;
      return hit ? ({ ...hit } as unknown as JobAggregateShape) : null;
    },
    rows,
  };
}

function fakeTimers() {
  const scheduled: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const timers = {
    setTimeout(fn: () => void, ms: number) {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    setInterval(fn: () => void, ms: number) {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimeout(handle: { cleared: boolean }) {
      handle.cleared = true;
    },
    clearInterval(handle: { cleared: boolean }) {
      handle.cleared = true;
    },
  };
  return { timers: timers as unknown as Timers, scheduled };
}

function fakeTurn(executed: string[], accepted: string[] = []): ActorTurnOps {
  return {
    handle: async (inbound) => {
      accepted.push(inbound.text ?? "");
      return "accepted";
    },
    executeWorker: (job) => {
      executed.push(String(job.id));
    },
    steerIntoRunning: async () => null,
    probe: async () => ({ kind: "absent", pending: 0 }),
    releaseWaiter: () => false,
    keyIsBusy: () => false,
    dropReceipts: async () => {},
    runner: () => {
      throw new Error("runner not used in actor unit tests");
    },
  };
}

function fakeStop(): TurnStopOps {
  return {
    terminationCode: () => "E5001",
    jobById: () => null,
    finishStalled: async () => false,
    spawnSuccessor: () => {
      throw new Error("not used");
    },
    cancelJob: async () => ({ rejected: "unknown" }),
    restartJob: async () => ({ rejected: "unknown" }),
    terminate: async () => "absent",
    cancel: () => false,
    reapWorker: async () => "absent",
    interrupt: async () => {},
  };
}

function harness(seed: Stored[]) {
  const jobs = fakeJobs(seed);
  let nowValue = NOW;
  const clock = { now: () => nowValue };
  const { timers, scheduled } = fakeTimers();
  const effects: TurnEffect[][] = [];
  const executed: string[] = [];
  const accepted: string[] = [];
  const state = new ActorState(fakeAddresses());
  const deps: ConversationActorDeps = {
    state,
    jobs: jobs as unknown as ConversationActorDeps["jobs"],
    turn: fakeTurn(executed, accepted),
    stop: fakeStop(),
    clock,
    timers,
    instanceId: "inst-test",
    effects: {
      async execute(_job: JobAggregateShape, list: TurnEffect[]) {
        effects.push(list);
        return [];
      },
    } satisfies EffectSink,
    facts: () => ({
      now: nowValue,
      prompt: "hello",
      chunkLimit: 4000,
      retryIntervalMs: 100,
    }),
  };
  return {
    deps,
    jobs,
    scheduled,
    effects,
    executed,
    accepted,
    advance: (ms: number) => (nowValue += ms),
  };
}

test("TC-AR1 mailbox serializes overlapping sends: later event waits for the earlier effect", async () => {
  const seed: Stored[] = [{ id: "j1", key: "k1", status: "queued" }];
  const { deps } = harness(seed);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const order: string[] = [];
  deps.effects = {
    async execute(job, list) {
      order.push(`start:${job.id}:${list.map((e) => e.type).join("|")}`);
      await gate;
      order.push("end");
      return [];
    },
  };
  const actor = new ConversationActor("k1", deps);
  const first = actor.send({ type: "worker-started", startedAt: NOW });
  const second = actor.send({ type: "cancel", reason: "user" });
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, [
    "start:j1:prompt-worker",
    "end",
    "start:j1:clear-progress|close-session",
    "end",
  ]);
});

test("TC-AR2 worker-started persists running and emits prompt-worker", async () => {
  const seed: Stored[] = [{ id: "j1", key: "k1", status: "queued" }];
  const { deps, jobs, effects } = harness(seed);
  const actor = new ConversationActor("k1", deps);
  await actor.send({ type: "worker-started", startedAt: NOW });
  assert.equal(jobs.get("j1")?.status, "running");
  assert.deepEqual(effects.at(-1), [{ type: "prompt-worker", jobId: "j1", prompt: "hello" }]);
});

test("TC-AR3 cancel on queued job cancels with clear-progress effect", async () => {
  const seed: Stored[] = [{ id: "j1", key: "k1", status: "queued" }];
  const { deps, jobs, effects } = harness(seed);
  const actor = new ConversationActor("k1", deps);
  await actor.send({ type: "cancel", reason: "user" });
  assert.equal(jobs.get("j1")?.status, "cancelled");
  assert.deepEqual(effects.at(-1), [{ type: "clear-progress", jobId: "j1" }]);
});

test("TC-AR4 delivery-settled finishes an answered job without effects", async () => {
  const seed: Stored[] = [{ id: "j1", key: "k1", status: "answered" }];
  const { deps, jobs, effects } = harness(seed);
  const actor = new ConversationActor("k1", deps);
  await actor.send({ type: "delivery-settled" });
  assert.equal(jobs.get("j1")?.status, "done");
  assert.deepEqual(effects.at(-1), []);
});

test("TC-AR5 retryable delivery failure schedules an actor-owned wake timer", async () => {
  const seed: Stored[] = [{ id: "j1", key: "k1", status: "answered" }];
  const { deps, jobs, scheduled, effects, advance } = harness(seed);
  const actor = new ConversationActor("k1", deps);
  await actor.send({ type: "delivery-failed", retryable: true });
  assert.equal(jobs.get("j1")?.status, "retrying");
  assert.equal(jobs.get("j1")?.deliveryRetryAt, isoAt(NOW + 100));
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]?.ms, 100);
  advance(100);
  scheduled[0]?.fn();
  await actor.idle();
  assert.equal(jobs.get("j1")?.status, "answered");
  assert.deepEqual(effects.at(-1), [{ type: "deliver-parts", jobId: "j1" }]);
});

test("TC-AR6 events for an unknown key are ignored without touching the store", async () => {
  const { deps, jobs, effects } = harness([]);
  const actor = new ConversationActor("ghost", deps);
  await actor.send({ type: "cancel", reason: "user" });
  assert.equal(jobs.rows.size, 0);
  assert.equal(effects.length, 0);
});

test("TC-AR7 ActorState is private per actor and closeAll releases its timers and listeners", async () => {
  const { deps, scheduled } = harness([]);
  const actor = new ConversationActor("k1", deps);
  const { timers } = deps;
  const idle = timers.setTimeout(() => {}, 1000);
  actor.state.setIdleTimer("k1", idle);
  let off = 0;
  actor.state.setDelivery("k1", {
    worker: { close: async () => {} } as never,
    off: () => {
      off += 1;
    },
  });
  actor.close();
  assert.equal(idle.cleared, true);
  assert.equal(off, 1);
  assert.equal(actor.state.workerFor("k1"), undefined);
  assert.ok(scheduled.length >= 1);
});

test("TC-AR8 ActorEffects dispatches in order and fails loudly on unmapped types", async () => {
  const calls: string[] = [];
  const handlers: EffectHandlerMap = {
    "clear-progress": (_job, effect) => {
      calls.push(`clear:${effect.jobId}`);
    },
    "close-session": (_job, effect) => {
      calls.push(`close:${effect.key}`);
    },
  };
  const executor = new ActorEffects(handlers);
  const job = { id: "j1", key: "k1", status: "queued" } as never;
  await executor.execute(job, [
    { type: "clear-progress", jobId: "j1" },
    { type: "close-session", key: "k1" },
  ]);
  assert.deepEqual(calls, ["clear:j1", "close:k1"]);
  await assert.rejects(
    executor.execute(job, [{ type: "prompt-worker", jobId: "j1", prompt: "x" }]),
    /unhandled-effect:prompt-worker/,
  );
});

test("TC-AR9 turnEffects maps every machine effect onto its port call", async () => {
  const calls: string[] = [];
  const ports: TurnEffectPorts = {
    promptWorker: async (job, prompt) => void calls.push(`prompt:${job.id}:${prompt}`),
    steerWorker: async (job) => void calls.push(`steer:${job.id}`),
    deliverParts: async (job) => void calls.push(`parts:${job.id}`),
    clearProgress: async (job) => void calls.push(`clear:${job.id}`),
    emitNotice: async (code, subject) => void calls.push(`notice:${code}:${subject}`),
    finishLoopRound: async (job) => void calls.push(`round:${job.id}`),
    drainInbox: () => void calls.push("drain"),
    closeSession: async (key) => void calls.push(`close:${key}`),
  };
  const executor = new ActorEffects(turnEffects(ports));
  const job = { id: "j1", key: "k1", status: "running" } as never;
  await executor.execute(job, [
    { type: "prompt-worker", jobId: "j1", prompt: "hi" },
    { type: "steer-worker", jobId: "j1", inbound: {} as never },
    { type: "deliver-parts", jobId: "j1" },
    { type: "clear-progress", jobId: "j1" },
    { type: "emit-notice", code: "E1", subject: "k1" },
    { type: "finish-loop-round", jobId: "j1" },
    { type: "drain-inbox", jobId: "j1" },
    { type: "close-session", key: "k1" },
  ]);
  assert.deepEqual(calls, [
    "prompt:j1:hi",
    "steer:j1",
    "parts:j1",
    "clear:j1",
    "notice:E1:k1",
    "round:j1",
    "drain",
    "close:k1",
  ]);
});

test("TC-AR10 supervisor routes each key to one actor and reuses it", async () => {
  const created: string[] = [];
  const supervisor = new ActorSupervisor({
    jobs: { get: () => null },
    create(key) {
      created.push(key);
      return new ConversationActor(key, harness([{ id: `j-${key}`, key, status: "queued" }]).deps);
    },
  });
  await supervisor.send("k1", { type: "cancel", reason: "user" });
  await supervisor.send("k1", { type: "cancel", reason: "user" });
  await supervisor.send("k2", { type: "cancel", reason: "user" });
  assert.deepEqual(created, ["k1", "k2"]);
  assert.equal(supervisor.size, 2);
});

test("TC-AR11 cap eviction only drops idle actors and never a busy one", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const created: string[] = [];
  const supervisor = new ActorSupervisor({
    jobs: { get: () => null },
    maxActors: 2,
    create(key) {
      created.push(key);
      const deps = harness([{ id: `j-${key}`, key, status: "queued" }]).deps;
      if (key === "busy")
        deps.effects = {
          async execute() {
            await gate;
            return [];
          },
        };
      return new ConversationActor(key, deps);
    },
  });
  await supervisor.send("idle1", { type: "delivery-settled" });
  const blocked = supervisor.send("busy", { type: "worker-started", startedAt: NOW });
  assert.deepEqual(supervisor.idleKeys(), ["idle1"]);
  const third = supervisor.send("third", { type: "cancel", reason: "user" });
  release();
  await Promise.all([blocked, third]);
  assert.deepEqual(
    supervisor.idleKeys().sort(),
    ["busy", "third"],
    `idle actor should be evicted, busy kept: created=${created.join(",")}`,
  );
  assert.equal(supervisor.size, 2);
});

test("TC-AR12 supervisor shutdownIdle closes timers and evicts only idle actors", async () => {
  const h1 = harness([{ id: "j1", key: "k1", status: "answered" }]);
  const a1 = new ConversationActor("k1", h1.deps);
  const h2 = harness([{ id: "j2", key: "k2", status: "queued" }]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h2.deps.effects = {
    async execute() {
      await gate;
      return [];
    },
  };
  const a2 = new ConversationActor("k2", h2.deps);
  const supervisor = new ActorSupervisor({
    jobs: { get: () => null },
    create: (key) => (key === "k1" ? a1 : a2),
  });
  await supervisor.send("k1", { type: "delivery-failed", retryable: true });
  assert.equal(h1.scheduled.length, 1);
  const blocked = supervisor.send("k2", { type: "worker-started", startedAt: NOW });
  assert.equal(supervisor.shutdownIdle(), 1);
  assert.equal(h1.scheduled[0]?.cleared, true);
  assert.equal(supervisor.size, 1);
  release();
  await blocked;
  assert.equal(supervisor.shutdownIdle(), 1);
  assert.equal(supervisor.size, 0);
});

test("TC-AR13 startJob marks running and routes worker-started through the mailbox", async () => {
  const h = harness([{ id: "j1", key: "k1", status: "queued" }]);
  const actor = new ConversationActor("k1", h.deps);
  actor.startJob(h.jobs.get("j1") as never);
  await actor.idle();
  assert.equal(actor.runningCount(), 1);
  assert.equal(h.jobs.get("j1")?.status, "running");
  assert.deepEqual(h.effects.at(-1), [{ type: "prompt-worker", jobId: "j1", prompt: "hello" }]);
});

test("TC-AR14 accept routes inbound policy through the actor mailbox", async () => {
  const h = harness([]);
  const actor = new ConversationActor("k1", h.deps);
  const result = await actor.accept({
    key: "k1",
    text: "hi",
    dedupeId: "d1",
  } as never);
  assert.equal(result, "accepted");
  assert.deepEqual(h.accepted, ["hi"]);
});
