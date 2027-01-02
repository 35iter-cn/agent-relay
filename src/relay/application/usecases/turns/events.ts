import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import type { Turn } from "../../../domain/turns/model.ts";

export interface RoundOutcome {
  delivered: boolean;
  noop: boolean;
  messageId: string | null;
  channel: string | null;
}

export interface TurnEventMap {
  drain: undefined;
  "round-outcome": { turn: Turn; result: RoundOutcome };
}

type Listener<T> = (payload: T) => void | Promise<void>;

export class TurnEvents {
  private readonly listeners = new Map<string, Set<(payload: unknown) => void | Promise<void>>>();

  on<K extends keyof TurnEventMap>(type: K, listener: Listener<TurnEventMap[K]>): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    const entry = listener as (payload: unknown) => void | Promise<void>;
    set.add(entry);
    return () => {
      set?.delete(entry);
    };
  }

  async emit<K extends keyof TurnEventMap>(type: K, payload: TurnEventMap[K]): Promise<void> {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        await listener(payload);
      } catch (error) {
        log("warn", "turn-event", type, errorMessage(error));
      }
    }
  }

  requestDrain(): void {
    void this.emit("drain", undefined);
  }
}
