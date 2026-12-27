import { isoAt } from "../shared/time.ts";
import { replyText } from "../replies.ts";
import { kindOf, isFinished } from "./model.ts";
import {
  DELIVERY_RETRY_INTERVAL_MS,
  DELIVERY_RETRY_WINDOW_MS,
  type DeliveryStep,
} from "./delivery.ts";
import type { JobAggregateShape } from "./entity.ts";
import type { Inbound, MediaPayload } from "./types.ts";

export type TurnPhase =
  | { kind: "scheduled" }
  | { kind: "queued" }
  | { kind: "running" }
  | { kind: "delivering" }
  | { kind: "retrying-delivery" }
  | { kind: "finished"; outcome: "done" | "failed" | "cancelled" | "interrupted" };

export type TurnEffect =
  | { type: "spawn-worker"; jobId: string }
  | { type: "prompt-worker"; jobId: string; prompt: string }
  | { type: "steer-worker"; jobId: string; inbound: Inbound }
  | { type: "deliver-segment"; jobId: string; segment: DeliveryStep }
  | { type: "deliver-parts"; jobId: string; delivered?: boolean }
  | { type: "clear-progress"; jobId: string }
  | { type: "emit-notice"; code: string; subject: string }
  | { type: "finish-loop-round"; jobId: string }
  | { type: "drain-inbox"; jobId: string }
  | { type: "close-session"; key: string };

export type TurnEvent =
  | { type: "inbound" }
  | { type: "worker-started"; instanceId?: string; startedAt: number }
  | { type: "worker-segment"; segment: DeliveryStep }
  | {
      type: "worker-result";
      text?: string | null;
      raw?: string | null;
      code?: string | null;
      handled?: boolean;
      terminated?: "cancelled" | "failed" | null;
      delivered?: boolean;
      error?: string | null;
    }
  | { type: "worker-exit"; exit?: number | null; killed?: boolean }
  | { type: "worker-question" }
  | { type: "delivery-settled"; noop?: boolean }
  | { type: "delivery-failed"; retryable: boolean }
  | { type: "timer" }
  | { type: "steer"; inbound: Inbound }
  | { type: "start-now" }
  | { type: "cancel"; reason?: string }
  | { type: "recover" };

export interface TurnFacts {
  now: number;
  prompt: string | null;
  media?: MediaPayload | null;
  chunkLimit: number;
  retryIntervalMs?: number;
  retryWindowLeftMs?: number;
}

export function derivePhase(job: JobAggregateShape): TurnPhase {
  switch (job.status) {
    case "scheduled":
      return { kind: "scheduled" };
    case "queued":
      return { kind: "queued" };
    case "running":
      return { kind: "running" };
    case "answered":
      return { kind: "delivering" };
    case "retrying":
      return { kind: "retrying-delivery" };
    default:
      return { kind: "finished", outcome: job.status };
  }
}

const ms = (value: unknown): number | null => {
  const at = Date.parse(String(value ?? ""));
  return Number.isFinite(at) ? at : null;
};

export function transitionTurn(
  job: JobAggregateShape,
  event: TurnEvent,
  facts: TurnFacts,
): { job: JobAggregateShape; effects: TurnEffect[] } {
  const keep = { job, effects: [] as TurnEffect[] };
  const touch = (
    patch: Partial<JobAggregateShape>,
  ): { job: JobAggregateShape; effects: TurnEffect[] } => ({
    job: { ...job, ...patch, updatedAt: isoAt(facts.now) },
    effects: [],
  });
  const withEffects = (
    next: { job: JobAggregateShape; effects: TurnEffect[] },
    effects: TurnEffect[],
  ) => ({ job: next.job, effects });

  if (event.type === "worker-started") {
    if (isFinished(job)) return keep;
    if (job.status !== "queued") return keep;
    const prompt = facts.prompt == null ? "" : String(facts.prompt);
    if (!prompt.trim()) {
      const loop = kindOf(job) === "loop";
      return touch({
        status: "failed",
        error: "empty-prompt",
        ...(loop ? { loopRoundStatus: "failed" } : {}),
      });
    }
    return withEffects(
      touch({
        status: "running",
        retryAt: null,
        lease: { pid: null, startTicks: null, startedAt: event.startedAt },
        ...(event.instanceId !== undefined ? { instanceId: event.instanceId } : {}),
      }),
      [{ type: "prompt-worker", jobId: job.id, prompt }],
    );
  }

  if (event.type === "worker-result") {
    if (isFinished(job)) return keep;
    if (event.handled) {
      return withEffects(touch({ status: "done", answer: null, lease: null }), [
        { type: "clear-progress", jobId: job.id },
      ]);
    }
    const record = String(event.text ?? event.raw ?? "");
    const code = event.code ?? null;
    if (code && kindOf(job) === "loop") {
      const terminal = event.terminated ?? "failed";
      return withEffects(
        touch({
          status: terminal,
          answer: null,
          raw: record || job.raw || null,
          ...(code ? { code } : {}),
          lease: null,
          loopOutput: null,
          loopRoundStatus: terminal,
        }),
        [
          { type: "emit-notice", code: code ?? "", subject: job.key },
          { type: "finish-loop-round", jobId: job.id },
        ],
      );
    }
    const patch: Partial<JobAggregateShape> = {
      status: event.terminated ?? "answered",
      answer: code ? replyText(code, facts.now) : (event.text ?? null),
      raw: record || null,
      lease: null,
      ...(code ? { code } : {}),
      ...(event.error != null ? { error: event.error } : {}),
      ...(kindOf(job) === "loop"
        ? { loopOutput: event.text ?? null, loopRoundStatus: event.terminated ?? "answered" }
        : {}),
    };
    return withEffects(touch(patch), [
      { type: "deliver-parts", jobId: job.id, ...(event.delivered ? { delivered: true } : {}) },
    ]);
  }

  if (event.type === "delivery-settled") {
    if (job.status !== "answered") return keep;
    return touch({ status: "done", answer: undefined, ...(event.noop ? { noop: true } : {}) });
  }

  if (event.type === "delivery-failed") {
    if (job.status !== "answered") return keep;
    const windowLeft = facts.retryWindowLeftMs ?? DELIVERY_RETRY_WINDOW_MS;
    const interval = facts.retryIntervalMs ?? DELIVERY_RETRY_INTERVAL_MS;
    if (event.retryable && windowLeft > 0) {
      const at = facts.now + Math.min(interval, windowLeft);
      return touch({ status: "retrying", deliveryRetryAt: isoAt(at) });
    }
    return touch({ status: "failed", error: "reply-failed" });
  }

  if (event.type === "timer") {
    if (job.status === "scheduled") {
      const due = ms(job.dueAt);
      if (due != null && due <= facts.now) return touch({ status: "queued" });
      return keep;
    }
    if (job.status === "retrying") {
      const due = ms(job.deliveryRetryAt);
      if (due != null && due <= facts.now)
        return withEffects(touch({ status: "answered" }), [
          { type: "deliver-parts", jobId: job.id },
        ]);
      return keep;
    }
    return keep;
  }

  if (event.type === "steer") {
    if (job.status !== "running") return keep;
    return { job, effects: [{ type: "steer-worker", jobId: job.id, inbound: event.inbound }] };
  }

  if (event.type === "start-now") return { job, effects: [{ type: "drain-inbox", jobId: job.id }] };

  if (event.type === "cancel") {
    if (isFinished(job)) return keep;
    if (job.status === "scheduled") return keep;
    if (job.status === "queued") {
      return withEffects(touch({ status: "cancelled", error: "cancelled" }), [
        { type: "clear-progress", jobId: job.id },
      ]);
    }
    const scheduled = kindOf(job) === "scheduled";
    return withEffects(
      touch({
        status: scheduled ? "cancelled" : "interrupted",
        ...(scheduled ? { error: "interrupted" } : {}),
        lease: null,
        answer: undefined,
        progress: null,
      }),
      [
        { type: "clear-progress", jobId: job.id },
        { type: "close-session", key: job.key },
      ],
    );
  }

  return keep;
}
