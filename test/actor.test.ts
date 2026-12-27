import { test } from "node:test";
import assert from "node:assert/strict";
import type { Timers } from "../src/application/contracts/clock.ts";
import { ConversationActor } from "../src/application/actors/conversation-actor.ts";
import type {
  ConversationActorDeps,
  EffectSink,
} from "../src/application/actors/conversation-actor.ts";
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
