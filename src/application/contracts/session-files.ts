import type { SessionSignal } from "./types.ts";

export interface SessionFilePort {
  readSignal(file: string, options?: { tailBytes?: number; maxBytes?: number }): SessionSignal;
  mtimeMs(file: string): number;
}
