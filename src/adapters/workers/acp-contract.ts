import type { spawn as spawnProcess } from "node:child_process";
export const HANDSHAKE_MS = 30_000;
export const STDERR_CAP = 8 * 1024;
export const ABORT_SETTLE_MS = 10_000;

/**
 * ACP content blocks carry images as `{ type: "image", data, mimeType }` — exactly the
 * shape expandAttachments produces (the source path is the carrier for other workers,
 * not part of the wire block).
 */
export function contentOf(text: unknown, images?: any[]): any[] {
  const content: any[] = [{ type: "text", text: String(text ?? "") }];
  for (const image of images ?? []) {
    content.push({ type: "image", data: image.data, mimeType: image.mimeType });
  }
  return content;
}

/**
 * Shared ACP worker: newline JSON-RPC over stdio, Pi-shaped events for core.
 * Cancel = notification `session/cancel` (no id). Mid-turn steer is degraded (queued).
 *
 * Harness-specific bits (spawn argv, initialize/auth/session/new) stay in the caller via
 * `defaultArgs` + `handshake`.
 *
 * @param {object} opts
 * @param {string} opts.kind worker kind label (`grok` / `opencode` / …)
 * @param {string[]} opts.defaultArgs argv when `args` is omitted
 * @param {(api: {
 *   request: (method: string, params?: object, timeoutMs?: number) => Promise<any>,
 *   notify: (method: string, params?: object) => boolean,
 *   log: Function,
 *   cwd: string,
 *   resumeSessionId: string | null,
 *   setSessionId: (id: string | null) => void,
 * }) => Promise<string>} opts.handshake resolves to the live sessionId
 * @param {string[]} [opts.promptCompleteMethods] extra/alias methods that settle a turn
 */
export type AcpWorkerOptions = {
  kind: string;
  bin: string;
  session?: any;
  cwd?: string;
  env?: Record<string, string>;
  log?: (...args: any[]) => void;
  deps?: { spawn?: typeof spawnProcess } & Record<string, any>;
  handshakeMs?: number;
  args?: string[] | null;
  defaultArgs: string[];
  resumeSessionId?: string | null;
  handshake: (api: AcpHandshakeApi) => Promise<string>;
  promptCompleteMethods?: string[];
};

export type AcpHandshakeApi = {
  request: (method: string, params?: Record<string, any>, timeoutMs?: number) => Promise<any>;
  notify: (method: string, params?: Record<string, any>) => boolean;
  log: (...args: any[]) => void;
  cwd: string;
  resumeSessionId: string | null;
  setSessionId: (id: string | null) => void;
  setSteering?: (value: any) => void;
};
