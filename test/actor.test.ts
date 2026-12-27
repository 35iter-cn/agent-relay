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
import { turnEffects } from "../src/application/actors/turn-effects.ts";
import type { TurnEffectPorts } from "../src/application/actors/turn-effects.ts";
import type { JobAggregateShape } from "../src/domain/jobs/entity.ts";
import type { TurnEffect } from "../src/domain/jobs/turn-machine.ts";
import { isoAt } from "../src/domain/shared/time.ts";

const NOW = 1_000;

type Stored = Record<string, unknown> & { id: string; key: string; status: string };

function fakeJobs(seed: Stored[]) {
  const rows = new Map<string, Stored>();
  for (const row of seed) rows.set(String(row.id), row);
  return {
    get(id: string) {
      return rows.get(String(id)) ?? null;
    },
    save(job: Stored) {
      rows.set(String(job.id), job);
      return 1;
    },
    latestForKey(key: string) {
      let hit: Stored | null = null;
      for (const row of rows.values()) if (row.key === key) hit = row;
      return hit;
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

function harness(seed: Stored[]) {
  const jobs = fakeJobs(seed);
  let nowValue = NOW;
  const clock = { now: () => nowValue };
  const { timers, scheduled } = fakeTimers();
  const effects: TurnEffect[][] = [];
  const deps = {
    jobs: jobs as never,
    clock,
    timers,
    effects: {
      async execute(_job: JobAggregateShape, list: TurnEffect[]) {
        effects.push(list);
      },
    } satisfies EffectSink,
    facts: (() => ({
      now: nowValue,
      prompt: "hello",
      chunkLimit: 4000,
      retryIntervalMs: 100,
    })) as never,
  } as unknown as ConversationActorDeps;
  return { deps, jobs, scheduled, effects, advance: (ms: number) => (nowValue += ms) };
}

test("AC-1 mailbox serializes overlapping sends: the later event runs only after the earlier effect completes", async () => {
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

test("AC-2 queued job plus worker-started persists running and emits prompt-worker", async () => {
  const seed: Stored[] = [{ id: "j1", key: "k1", status: "queued" }];
  const { deps, jobs, effects } = harness(seed);
  const actor = new ConversationActor("k1", deps);
  await actor.send({ type: "worker-started", startedAt: NOW });
  assert.equal(jobs.rows.get("j1")?.status, "running");
  assert.deepEqual(effects.at(-1), [{ type: "prompt-worker", jobId: "j1", prompt: "hello" }]);
});

test("AC-3 cancel on queued job cancels with clear-progress effect", async () => {
  const seed: Stored[] = [{ id: "j1", key: "k1", status: "queued" }];
  const { deps, jobs, effects } = harness(seed);
  const actor = new ConversationActor("k1", deps);
  await actor.send({ type: "cancel", reason: "user" });
  assert.equal(jobs.rows.get("j1")?.status, "cancelled");
  assert.deepEqual(effects.at(-1), [{ type: "clear-progress", jobId: "j1" }]);
});

test("AC-4 delivery-settled finishes an answered job without effects", async () => {
  const seed: Stored[] = [{ id: "j1", key: "k1", status: "answered" }];
  const { deps, jobs, effects } = harness(seed);
  const actor = new ConversationActor("k1", deps);
  await actor.send({ type: "delivery-settled" });
  assert.equal(jobs.rows.get("j1")?.status, "done");
  assert.deepEqual(effects.at(-1), []);
});

test("AC-5 retryable delivery failure schedules a wake timer that redelivers when due", async () => {
  const seed: Stored[] = [{ id: "j1", key: "k1", status: "answered" }];
  const { deps, jobs, scheduled, effects, advance } = harness(seed);
  const actor = new ConversationActor("k1", deps);
  await actor.send({ type: "delivery-failed", retryable: true });
  assert.equal(jobs.rows.get("j1")?.status, "retrying");
  assert.equal(jobs.rows.get("j1")?.deliveryRetryAt, isoAt(NOW + 100));
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]?.ms, 100);
  advance(100);
  scheduled[0]?.fn();
  await actor.idle();
  assert.equal(jobs.rows.get("j1")?.status, "answered");
  assert.deepEqual(effects.at(-1), [{ type: "deliver-parts", jobId: "j1" }]);
});

test("AC-6 events for an unknown key are ignored without touching the store", async () => {
  const { deps, jobs, effects } = harness([]);
  const actor = new ConversationActor("ghost", deps);
  await actor.send({ type: "cancel", reason: "user" });
  assert.equal(jobs.rows.size, 0);
  assert.equal(effects.length, 0);
});

test("AC-7 effects executor dispatches in order and fails loudly on unmapped types", async () => {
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
    executor.execute(job, [{ type: "spawn-worker", jobId: "j1" }]),
    /unhandled-effect:spawn-worker/,
  );
});

test("AC-8 supervisor routes each key to exactly one actor and reuses it", async () => {
  const created: string[] = [];
  const supervisor = new ActorSupervisor({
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

test("AC-9 cap eviction only drops idle actors and never a busy one", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const created: string[] = [];
  const supervisor = new ActorSupervisor({
    maxActors: 2,
    create(key) {
      created.push(key);
      const deps = harness([{ id: `j-${key}`, key, status: "queued" }]).deps;
      if (key === "busy")
        deps.effects = {
          async execute() {
            await gate;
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

test("AC-10 recover replays one event per unfinished job and reports the count", async () => {
  const supervisor = new ActorSupervisor({
    create(key) {
      return new ConversationActor(key, harness([{ id: "j1", key, status: "queued" }]).deps);
    },
  });
  const routed = await supervisor.recover([{ id: "j1", key: "k1" }], () => ({ type: "recover" }));
  assert.equal(routed, 1);
  assert.equal(supervisor.size, 1);
});

test("AC-11 turn effects map every machine effect onto its port call", async () => {
  const calls: string[] = [];
  const wakes: [string, number][] = [];
  const ports: TurnEffectPorts = {
    spawnWorker: async (job) => void calls.push(`spawn:${job.id}`),
    promptWorker: async (job, prompt) => void calls.push(`prompt:${job.id}:${prompt}`),
    steerWorker: async (job) => void calls.push(`steer:${job.id}`),
    deliverSegment: async (job, text) => void calls.push(`segment:${job.id}:${text}`),
    deliverParts: async (job) => void calls.push(`parts:${job.id}`),
    clearProgress: async (job) => void calls.push(`clear:${job.id}`),
    emitNotice: async (code, subject) => void calls.push(`notice:${code}:${subject}`),
    finishLoopRound: async (job) => void calls.push(`round:${job.id}`),
    closeSession: async (key) => void calls.push(`close:${key}`),
    scheduleWake: (jobId, at) => void wakes.push([jobId, at]),
  };
  const executor = new ActorEffects(turnEffects(ports));
  const job = { id: "j1", key: "k1", status: "running" } as never;
  await executor.execute(job, [
    { type: "spawn-worker", jobId: "j1" },
    { type: "prompt-worker", jobId: "j1", prompt: "hi" },
    { type: "deliver-segment", jobId: "j1", segment: { text: "seg" } as never },
    { type: "deliver-parts", jobId: "j1" },
    { type: "clear-progress", jobId: "j1" },
    { type: "emit-notice", code: "E1", subject: "k1" },
    { type: "finish-loop-round", jobId: "j1" },
    { type: "wake-at", jobId: "j1", at: 42 },
    { type: "close-session", key: "k1" },
  ]);
  assert.deepEqual(calls, [
    "spawn:j1",
    "prompt:j1:hi",
    "segment:j1:seg",
    "parts:j1",
    "clear:j1",
    "notice:E1:k1",
    "round:j1",
    "close:k1",
  ]);
  assert.deepEqual(wakes, [["j1", 42]]);
});

test("AC-12 shutdownIdle closes timers and evicts only idle actors", async () => {
  const h1 = harness([{ id: "j1", key: "k1", status: "answered" }]);
  const a1 = new ConversationActor("k1", h1.deps);
  const supervisor = new ActorSupervisor({ create: (key) => (key === "k1" ? a1 : a2) });
  await supervisor.send("k1", { type: "delivery-failed", retryable: true });
  assert.equal(h1.scheduled.length, 1);

  const h2 = harness([{ id: "j2", key: "k2", status: "queued" }]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h2.deps.effects = {
    async execute() {
      await gate;
    },
  };
  const a2 = new ConversationActor("k2", h2.deps);
  const blocked = supervisor.send("k2", { type: "worker-started", startedAt: NOW });
  assert.equal(supervisor.shutdownIdle(), 1);
  assert.equal(h1.scheduled[0]?.cleared, true);
  assert.equal(supervisor.size, 1);
  release();
  await blocked;
  assert.equal(supervisor.shutdownIdle(), 1);
  assert.equal(supervisor.size, 0);
});

test("AC-13 inbound without a stored job creates one through the injected factory", async () => {
  const h = harness([]);
  const created = { id: "j-new", key: "k1", status: "queued" };
  h.deps.createInbound = ((inbound: unknown) => {
    assert.ok(inbound);
    h.jobs.rows.set("j-new", created as never);
    return created as never;
  }) as never;
  const actor = new ConversationActor("k1", h.deps);
  await actor.send({ type: "inbound" }, { text: "hi" } as never);
  assert.equal(h.jobs.rows.get("j-new")?.status, "queued");
  assert.deepEqual(h.effects.at(-1), []);
  assert.equal(h.scheduled.length, 0);
});

test("AC-14 inbound without payload or factory record is dropped silently", async () => {
  const h = harness([]);
  h.deps.createInbound = (() => null) as never;
  const actor = new ConversationActor("k1", h.deps);
  await actor.send({ type: "inbound" });
  await actor.send({ type: "inbound" }, { text: "hi" } as never);
  assert.equal(h.jobs.rows.size, 0);
  assert.equal(h.effects.length, 0);
});
