import type { Inbound } from "../../domain/jobs/types.ts";
import type { JobAggregateShape } from "../../domain/jobs/entity.ts";
import type { TurnEvent } from "../../domain/jobs/turn-machine.ts";
import type { EffectHandlerMap } from "./actor-effects.ts";

export interface TurnEffectPorts {
  spawnWorker(job: JobAggregateShape): Promise<void>;
  promptWorker(job: JobAggregateShape, prompt: string): Promise<void>;
  steerWorker(job: JobAggregateShape, inbound: Inbound): Promise<void>;
  deliverSegment(job: JobAggregateShape, text: string): Promise<void>;
  deliverParts(job: JobAggregateShape, delivered?: boolean): Promise<TurnEvent | null | undefined>;
  clearProgress(job: JobAggregateShape): Promise<void>;
  emitNotice(code: string, subject: string): Promise<void>;
  finishLoopRound(job: JobAggregateShape): Promise<void>;
  drainInbox(): void;
  closeSession(key: string): Promise<void>;
}

export function turnEffects(ports: TurnEffectPorts): EffectHandlerMap {
  return {
    "spawn-worker": (job) => ports.spawnWorker(job),
    "prompt-worker": (job, effect) => ports.promptWorker(job, effect.prompt),
    "steer-worker": (job, effect) => ports.steerWorker(job, effect.inbound),
    "deliver-segment": (job, effect) =>
      ports.deliverSegment(job, String(effect.segment.text ?? "")),
    "deliver-parts": (job, effect) => ports.deliverParts(job, effect.delivered),
    "clear-progress": (job) => ports.clearProgress(job),
    "emit-notice": (_job, effect) => ports.emitNotice(effect.code, effect.subject),
    "finish-loop-round": (job) => ports.finishLoopRound(job),
    "drain-inbox": () => ports.drainInbox(),
    "close-session": (_job, effect) => ports.closeSession(effect.key),
  };
}
