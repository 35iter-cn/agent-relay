import type { TurnEvent } from "../../domain/jobs/turn-machine.ts";

export type ActorEvent = TurnEvent;

export interface RoutedEvent {
  key: string;
  event: ActorEvent;
}
