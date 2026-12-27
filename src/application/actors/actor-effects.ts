import type { TurnEffect } from "../../domain/jobs/turn-machine.ts";
import type { TurnEvent } from "../../domain/jobs/turn-machine.ts";
import type { JobAggregateShape } from "../../domain/jobs/entity.ts";
import type { EffectSink } from "./conversation-actor.ts";

export type EffectHandlerMap = {
  [K in TurnEffect["type"]]?: (
    job: JobAggregateShape,
    effect: Extract<TurnEffect, { type: K }>,
  ) => Promise<TurnEvent | null | undefined | void> | TurnEvent | null | undefined | void;
};

type AnyHandler = (
  job: JobAggregateShape,
  effect: TurnEffect,
) => Promise<TurnEvent | null | undefined | void> | TurnEvent | null | undefined | void;

export class ActorEffects implements EffectSink {
  constructor(private readonly handlers: EffectHandlerMap) {}

  async execute(job: JobAggregateShape, effects: TurnEffect[]): Promise<TurnEvent[]> {
    const followUps: TurnEvent[] = [];
    for (const effect of effects) {
      const handler = this.handlers[effect.type] as AnyHandler | undefined;
      if (!handler) throw new Error(`unhandled-effect:${effect.type}`);
      const result = await handler(job, effect);
      if (result) followUps.push(result);
    }
    return followUps;
  }
}
