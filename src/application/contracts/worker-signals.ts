import type { SessionSignal } from "./services.ts";

export interface WorkerSignalPort {
  readonly toolGraceMs: number;
  declaredTimeoutMs(
    open: { tools?: Array<{ declaredMs?: unknown }> } | null | undefined,
  ): number | null;
  headOfArgs(args: unknown): string;
  readSessionSignal(
    file: string,
    options?: { tailBytes?: number; maxBytes?: number },
  ): SessionSignal;
}

export interface FileStatPort {
  mtimeMs(file: string): number;
}
