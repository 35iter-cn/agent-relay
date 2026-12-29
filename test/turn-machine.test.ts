import test from "node:test";
import assert from "node:assert/strict";
import { createJob } from "../src/domain/jobs/model.ts";
import { replyText } from "../src/domain/replies.ts";
import {
  derivePhase,
  transitionTurn,
  type TurnEvent,
  type TurnFacts,
} from "../src/domain/jobs/turn-machine.ts";
import type { JobAggregateShape } from "../src/domain/jobs/entity.ts";

const NOW = Date.parse("2026-12-27T08:00:00.000Z");
const isoNow = () => "2026-12-27T08:00:00.000Z";

const facts = (over: Partial<TurnFacts> = {}): TurnFacts => ({
  now: NOW,
  prompt: "hello",
  media: null,
  chunkLimit: 4000,
  ...over,
});

function job(over: Partial<JobAggregateShape> = {}): JobAggregateShape {
  const base = createJob("job-1", { text: "hi", dedupeId: "d1", key: "slack-1-relay" }, isoNow);
  return { ...base, ...over };
}

const steerInbound = {
  text: "more",
  rootText: "more",
  channel: null,
  authorId: null,
  authorUsername: null,
  authorType: null,
  authorBotId: null,
  mentioned: [],
  dedupeId: "d2",
  name: null,
  promptFile: null,
  messageId: null,
  thread: null,
  replyTo: null,
  boundKey: null,
  channelPost: null,
  attachments: [],
  botId: null,
};

test("TC-TM1 derivePhase maps every status to its phase", () => {
  assert.deepEqual(derivePhase(job({ status: "scheduled" })), { kind: "scheduled" });
  assert.deepEqual(derivePhase(job({ status: "queued" })), { kind: "queued" });
  assert.deepEqual(derivePhase(job({ status: "running" })), { kind: "running" });
  assert.deepEqual(derivePhase(job({ status: "answered" })), { kind: "delivering" });
  assert.deepEqual(derivePhase(job({ status: "retrying" })), { kind: "retrying-delivery" });
  assert.deepEqual(derivePhase(job({ status: "done" })), { kind: "finished", outcome: "done" });
  assert.deepEqual(derivePhase(job({ status: "failed" })), { kind: "finished", outcome: "failed" });
  assert.deepEqual(derivePhase(job({ status: "cancelled" })), {
    kind: "finished",
    outcome: "cancelled",
  });
  assert.deepEqual(derivePhase(job({ status: "interrupted" })), {
    kind: "finished",
    outcome: "interrupted",
  });
});

test("TC-TM2 derivePhase ignores runtime extras", () => {
  const phase = derivePhase(
    job({ status: "queued", retryAt: isoNow(), deliveryRetryAt: isoNow(), lease: null }),
  );
  assert.deepEqual(phase, { kind: "queued" });
});

test("TC-TM3 worker-started moves queued to running and prompts", () => {
  const started = Date.parse("2026-12-27T07:59:58.000Z");
  const next = transitionTurn(
    job({ status: "queued", retryAt: isoNow() }),
    { type: "worker-started", instanceId: "inst-1", startedAt: started },
    facts(),
  );
  assert.equal(next.job.status, "running");
  assert.equal(next.job.retryAt, null);
  assert.deepEqual(next.job.lease, { pid: null, startTicks: null, startedAt: started });
  assert.equal(next.job.instanceId, "inst-1");
  assert.equal(next.job.updatedAt, isoNow());
  assert.deepEqual(next.effects, [{ type: "prompt-worker", jobId: "job-1", prompt: "hello" }]);
});

test("TC-TM4 worker-started always enters running and lets the executor resolve the prompt", () => {
  const next = transitionTurn(
    job(),
    { type: "worker-started", startedAt: NOW },
    facts({ prompt: "  " }),
  );
  assert.equal(next.job.status, "running");
  assert.deepEqual(next.effects, [{ type: "prompt-worker", jobId: "job-1", prompt: "  " }]);
});

test("TC-TM5 worker-started with null facts prompt still enters running", () => {
  const next = transitionTurn(
    job({ kind: "loop" }),
    { type: "worker-started", startedAt: NOW },
    facts({ prompt: null }),
  );
  assert.equal(next.job.status, "running");
  assert.deepEqual(next.effects, [{ type: "prompt-worker", jobId: "job-1", prompt: "" }]);
});

test("TC-TM6 worker-started is ignored once finished or not queued", () => {
  const done = transitionTurn(
    job({ status: "done" }),
    { type: "worker-started", startedAt: NOW },
    facts(),
  );
  assert.equal(done.job.status, "done");
  const answering = transitionTurn(
    job({ status: "answered" }),
    { type: "worker-started", startedAt: NOW },
    facts(),
  );
  assert.equal(answering.job.status, "answered");
  assert.deepEqual(answering.effects, []);
});

test("TC-TM7 handled worker-result finishes with clear-progress", () => {
  const next = transitionTurn(
    job({ status: "running" }),
    { type: "worker-result", handled: true },
    facts(),
  );
  assert.equal(next.job.status, "done");
  assert.equal(next.job.answer, null);
  assert.equal(next.job.lease, null);
  assert.deepEqual(next.effects, [{ type: "clear-progress", jobId: "job-1" }]);
});

test("TC-TM8 plain worker-result answers and delivers", () => {
  const next = transitionTurn(
    job({ status: "running" }),
    { type: "worker-result", text: "the answer" },
    facts(),
  );
  assert.equal(next.job.status, "answered");
  assert.equal(next.job.answer, "the answer");
  assert.equal(next.job.raw, "the answer");
  assert.equal(next.job.lease, null);
  assert.deepEqual(next.effects, [{ type: "deliver-parts", jobId: "job-1" }]);
});

test("TC-TM9 terminated worker-result keeps the caller's terminal status", () => {
  const next = transitionTurn(
    job({ status: "running" }),
    { type: "worker-result", code: "E2002", raw: "tail", terminated: "failed" },
    facts(),
  );
  assert.equal(next.job.status, "failed");
  assert.equal(next.job.code, "E2002");
  assert.equal(next.job.answer, replyText("E2002", NOW));
  assert.deepEqual(next.effects, [{ type: "deliver-parts", jobId: "job-1" }]);
});

test("TC-TM10 loop worker-result with code terminates round and notifies", () => {
  const next = transitionTurn(
    job({ status: "running", kind: "loop", loopOutput: "stale" }),
    { type: "worker-result", code: "E1001", terminated: "cancelled" },
    facts(),
  );
  assert.equal(next.job.status, "cancelled");
  assert.equal(next.job.loopRoundStatus, "cancelled");
  assert.equal(next.job.loopOutput, null);
  assert.equal(next.job.answer, null);
  assert.deepEqual(next.effects, [
    { type: "emit-notice", code: "E1001", subject: "slack-1-relay" },
    { type: "finish-loop-round", jobId: "job-1" },
  ]);
});

test("TC-TM11 loop worker-result without code records loop output", () => {
  const next = transitionTurn(
    job({ status: "running", kind: "loop" }),
    { type: "worker-result", text: "round text" },
    facts(),
  );
  assert.equal(next.job.status, "answered");
  assert.equal(next.job.loopOutput, "round text");
  assert.equal(next.job.loopRoundStatus, "answered");
});

test("TC-TM12 late worker-result on finished job is dropped", () => {
  const next = transitionTurn(
    job({ status: "done" }),
    { type: "worker-result", text: "late" },
    facts(),
  );
  assert.equal(next.job.status, "done");
  assert.equal(next.job.raw, undefined);
  assert.deepEqual(next.effects, []);
});

test("TC-TM13 delivery-settled finishes delivering jobs", () => {
  const next = transitionTurn(
    job({ status: "answered", answer: "x" }),
    { type: "delivery-settled" },
    facts(),
  );
  assert.equal(next.job.status, "done");
  assert.equal(next.job.answer, undefined);
  assert.deepEqual(next.effects, []);
});

test("TC-TM14 delivery-settled noop marks the round", () => {
  const next = transitionTurn(
    job({ status: "answered", answer: "" }),
    { type: "delivery-settled", noop: true },
    facts(),
  );
  assert.equal(next.job.status, "done");
  assert.equal(next.job.noop, true);
});

test("TC-TM15 retryable delivery failure schedules a retry at min(interval, window)", () => {
  const next = transitionTurn(
    job({ status: "answered" }),
    { type: "delivery-failed", retryable: true },
    facts({ retryIntervalMs: 30_000, retryWindowLeftMs: 90_000 }),
  );
  assert.equal(next.job.status, "retrying");
  assert.equal(next.job.deliveryRetryAt, new Date(NOW + 30_000).toISOString());
});

test("TC-TM16 exhausted or non-retryable delivery failure ends the job", () => {
  const exhausted = transitionTurn(
    job({ status: "answered" }),
    { type: "delivery-failed", retryable: true },
    facts({ retryWindowLeftMs: 0 }),
  );
  assert.equal(exhausted.job.status, "failed");
  assert.equal(exhausted.job.error, "reply-failed");
  const hard = transitionTurn(
    job({ status: "answered" }),
    { type: "delivery-failed", retryable: false },
    facts(),
  );
  assert.equal(hard.job.status, "failed");
});

test("TC-TM17 due timer resumes retrying delivery", () => {
  const next = transitionTurn(
    job({ status: "retrying", deliveryRetryAt: new Date(NOW - 1000).toISOString() }),
    { type: "timer" },
    facts(),
  );
  assert.equal(next.job.status, "answered");
  assert.deepEqual(next.effects, [{ type: "deliver-parts", jobId: "job-1" }]);
});

test("TC-TM18 early timer leaves retrying and scheduled jobs alone", () => {
  const retrying = transitionTurn(
    job({ status: "retrying", deliveryRetryAt: new Date(NOW + 60_000).toISOString() }),
    { type: "timer" },
    facts(),
  );
  assert.equal(retrying.job.status, "retrying");
  const scheduled = transitionTurn(
    job({ status: "scheduled", dueAt: new Date(NOW + 60_000).toISOString() }),
    { type: "timer" },
    facts(),
  );
  assert.equal(scheduled.job.status, "scheduled");
});

test("TC-TM19 due timer queues scheduled jobs", () => {
  const next = transitionTurn(
    job({ status: "scheduled", dueAt: new Date(NOW - 1000).toISOString() }),
    { type: "timer" },
    facts(),
  );
  assert.equal(next.job.status, "queued");
});

test("TC-TM20 cancel rejects scheduled-status jobs", () => {
  const next = transitionTurn(job({ status: "scheduled" }), { type: "cancel" }, facts());
  assert.equal(next.job.status, "scheduled");
  assert.deepEqual(next.effects, []);
});

test("TC-TM21 cancel on queued job ends it with clear-progress", () => {
  const next = transitionTurn(job({ status: "queued" }), { type: "cancel" }, facts());
  assert.equal(next.job.status, "cancelled");
  assert.equal(next.job.error, "cancelled");
  assert.deepEqual(next.effects, [{ type: "clear-progress", jobId: "job-1" }]);
});

test("TC-TM22 cancel interrupts running conversation jobs", () => {
  const next = transitionTurn(
    job({
      status: "running",
      answer: "partial",
      progress: { at: NOW },
      lease: { pid: 42, startTicks: null, startedAt: NOW },
    }),
    { type: "cancel" },
    facts(),
  );
  assert.equal(next.job.status, "interrupted");
  assert.equal(next.job.lease, null);
  assert.equal(next.job.answer, undefined);
  assert.equal(next.job.progress, null);
  assert.deepEqual(next.effects, [
    { type: "clear-progress", jobId: "job-1" },
    { type: "close-session", key: "slack-1-relay" },
  ]);
});

test("TC-TM23 cancel on running scheduled job ends it cancelled", () => {
  const next = transitionTurn(
    job({ status: "running", kind: "scheduled" }),
    { type: "cancel" },
    facts(),
  );
  assert.equal(next.job.status, "cancelled");
  assert.equal(next.job.error, "interrupted");
});

test("TC-TM24 steer reaches a running worker only", () => {
  const event: TurnEvent = { type: "steer", inbound: steerInbound };
  const running = transitionTurn(job({ status: "running" }), event, facts());
  assert.equal(running.job.status, "running");
  assert.deepEqual(running.effects, [
    { type: "steer-worker", jobId: "job-1", inbound: steerInbound },
  ]);
  const queued = transitionTurn(job({ status: "queued" }), event, facts());
  assert.deepEqual(queued.effects, []);
});

test("TC-TM25 recover never changes the record", () => {
  for (const status of ["queued", "running", "answered", "retrying", "done"] as const) {
    const next = transitionTurn(job({ status }), { type: "recover" }, facts());
    assert.equal(next.job.status, status);
    assert.deepEqual(next.effects, []);
  }
});

test("TC-TM26 transitions never mutate the input record", () => {
  const before = job({ status: "running" });
  const snapshot = JSON.stringify(before);
  transitionTurn(before, { type: "worker-result", text: "x" }, facts());
  transitionTurn(before, { type: "cancel" }, facts());
  assert.equal(JSON.stringify(before), snapshot);
});
