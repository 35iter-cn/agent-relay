import type { spawn as spawnProcess } from "node:child_process";
import type { Log } from "../../application/contracts/config.ts";
import type {
  WorkerFactoryOptions,
  WorkerPromptInput,
} from "../../application/contracts/runtime.ts";

export const HANDSHAKE_MS = 30_000;
export const STDERR_CAP = 8 * 1024;
export const ABORT_SETTLE_MS = 10_000;

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/**
 * ACP content blocks carry images as `{ type: "image", data, mimeType }` — exactly the
 * shape expandAttachments produces (the source path is the carrier for other workers,
 * not part of the wire block).
 */
export function contentOf(text: unknown, images?: WorkerPromptInput["images"]): AcpContentBlock[] {
  const content: AcpContentBlock[] = [{ type: "text", text: String(text ?? "") }];
  for (const image of images ?? []) {
    content.push({ type: "image", data: image.data, mimeType: image.mimeType });
  }
  return content;
}

export interface AcpHandshakeApi {
  request: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown> | null>;
  notify: (method: string, params?: Record<string, unknown>) => boolean;
  log: Log;
  cwd: string;
  resumeSessionId: string | null;
  setSessionId: (id: string | null) => void;
  setSteering?: (value: boolean) => void;
}

export type AcpWorkerOptions = Omit<
  WorkerFactoryOptions,
  "handshake" | "deps" | "log" | "bin" | "kind" | "defaultArgs"
> & {
  kind: string;
  bin: string;
  defaultArgs: string[];
  handshake: (api: AcpHandshakeApi) => Promise<string>;
  deps?: { spawn?: typeof spawnProcess } & Record<string, unknown>;
  log?: Log;
};
