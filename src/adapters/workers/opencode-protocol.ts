import { pathToFileURL } from "node:url";
import type { WorkerExit, WorkerPromptInput } from "../../application/contracts/runtime.ts";
import type { WorkerListener } from "./types.ts";

export const SERVER_STARTUP_MS = 30_000;
export const STDERR_CAP = 8 * 1024;
export const SSE_BACKOFF_START_MS = 1_000;
export const SSE_BACKOFF_MAX_MS = 30_000;
export const ABORT_SETTLE_MS = 10_000;
export const ACTIVITY_THROTTLE_MS = 2_000;
export const SEEN_CAP = 4_000;
export const STOP_GRACE_MS = 5_000;

/**
 * The server takes `files: [{ uri }]`, not base64 image blocks. The relay lands
 * attachments on the same host, so a `file://` path is the carrier; an image without
 * a path falls back to its `data:` URI. Nothing is dropped.
 */
export function filesOf(images?: WorkerPromptInput["images"]): Array<{ uri: string }> {
  return (images ?? []).map((image) => ({
    uri: image.path
      ? pathToFileURL(image.path).href
      : `data:${image.mimeType};base64,${image.data}`,
  }));
}

/** Events that mean "the turn is alive", never answer text. */
export const ACTIVITY_TYPES = new Set([
  "session.text.started",
  "session.text.delta",
  "session.step.started",
  "session.step.first-token",
  "session.step.streamed",
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.shell.started",
  "session.shell.ended",
]);

export const STEP_FINISH_REASONS = new Map([
  ["tool-calls", "toolUse"],
  ["stop", "stop"],
  ["length", "length"],
]);

export function stepStopReason(finish: unknown): string {
  const value = String(finish ?? "");
  return STEP_FINISH_REASONS.get(value) ?? value;
}

export type TurnState = {
  started: boolean;
  settled: boolean;
  replayed: boolean;
  texts: Map<string, string>;
  messageId: string | null;
  seq: number;
};
export type SessionState = {
  sessionId: string;
  key: unknown;
  openedGeneration: number;
  promptBusy: boolean;
  wake: boolean;
  executing: boolean;
  aborting: boolean;
  turn: TurnState | null;
  listeners: Set<WorkerListener>;
  exitListeners: Set<(exited: WorkerExit) => void>;
  waiters: Set<(value?: boolean) => void>;
  toolNames: Map<string, string | null>;
  lastActivityEmittedAt: number;
};
