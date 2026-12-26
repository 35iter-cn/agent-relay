import type { Log } from "../../application/contracts/config.ts";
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

export function asRecord(value: unknown): WorkerRecord {
  return value && typeof value === "object" ? (value as WorkerRecord) : {};
}

export function textOf(value: unknown, fallback: string = ""): string {
  return value == null ? fallback : String(value);
}

export function imageList(images: unknown): WorkerImage[] {
  return Array.isArray(images) ? (images as WorkerImage[]) : [];
}

export interface ChildProcessLike {
  pid?: number;
  stdout?: {
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    setEncoding?(encoding: string): unknown;
  } | null;
  stderr?: {
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    setEncoding?(encoding: string): unknown;
  } | null;
  stdin?: {
    on?(event: string, listener: (...args: unknown[]) => void): unknown;
    write?(data: string): unknown;
    end?(): unknown;
  } | null;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  kill?(signal?: string | number): unknown;
}

export type LogFn = Log;
