import type { TurnEffect } from "../../domain/jobs/turn-machine.ts";
import type { JobAggregateShape } from "../../domain/jobs/entity.ts";
import type { EffectSink } from "./conversation-actor.ts";

export type EffectHandlerMap = {
  [K in TurnEffect["type"]]?: (
    job: JobAggregateShape,
    effect: Extract<TurnEffect, { type: K }>,
  ) => Promise<void> | void;
};

type AnyHandler = (job: JobAggregateShape, effect: TurnEffect) => Promise<void> | void;

export class ActorEffects implements EffectSink {
  constructor(private readonly handlers: EffectHandlerMap) {}

  async execute(job: JobAggregateShape, effects: TurnEffect[]): Promise<void> {
    for (const effect of effects) {
      const handler = this.handlers[effect.type] as AnyHandler | undefined;
      if (!handler) throw new Error(`unhandled-effect:${effect.type}`);
      await handler(job, effect);
    }
  }
}
