import type { InteractionRecord } from "../../application/contracts/runtime.ts";

export type WorkerRecord = Record<string, unknown>;

export interface WorkerImage {
  type?: string;
  data: string;
  mimeType: string;
  path?: string;
}

export type WorkerListener = (record: InteractionRecord) => void;
export type ExitListener = (exited: { code: number | null; signal: string | null }) => void;

export function textOf(value: unknown, fallback: string = ""): string {
  return value == null ? fallback : String(value);
}

