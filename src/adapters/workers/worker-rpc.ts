import { readFileSync } from "node:fs";
import { spawn as spawnProcess } from "node:child_process";
import { extname } from "node:path";
import { INTERACTION_REQUEST } from "./contract.ts";
import { mimeForExt } from "../../infra/shared/mime.ts";

export const HANDSHAKE_MS = 10_000;
export const STDERR_CAP = 8 * 1024;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

export function createRpcWorker({ bin, session, resumeSessionId = null, cwd, env = {}, log = () => {}, deps = {}, handshakeMs = HANDSHAKE_MS, args = null }: { bin: string; session?: any; resumeSessionId?: any; cwd?: string; env?: Record<string, string>; log?: (...args: any[]) => void; deps?: { spawn?: typeof spawnProcess } & Record<string, any>; handshakeMs?: number; args?: string[] | null }) {
  const spawn = deps.spawn ?? spawnProcess;
  // Unified resume: only pass --session-id when the DB already has one. Otherwise let the
  // harness create a session and report its id back for recordHarnessSession to persist.
  const child = spawn(
    bin,
    args ?? ["--mode", "rpc", ...(resumeSessionId ? ["--session-id", String(resumeSessionId)] : [])],
    {
      cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    },
  );
  const pending = new Map<string, { resolve: (value: any) => void; reject: (reason: any) => void; timer: ReturnType<typeof setTimeout> }>();
  const eventListeners = new Set<(record: any) => void>();
  const exitListeners = new Set<(exited: any) => void>();
  let buffer = "";
  let stderr = "";
  let seq = 0;
  let exited: { code: number | null; signal: string | null } | null = null;

  function write(record: any): boolean {
    if (exited || !child.stdin?.writable) return false;
    child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  function emit(record: any): void {
    for (const listener of eventListeners) {
      try {
        listener(record);
      } catch (error) {
        log("warn", "rpc-listener", String(error instanceof Error ? error.message : error));
      }
    }
  }

  function handleRecord(record: any): void {
    if (record.type === "extension_ui_request") {
      if (DIALOG_METHODS.has(record.method)) {
        // The extension is blocked until this is answered. Report it before answering,
        // so the kernel can say in its own voice what a cancelled dialog means; then
        // cancel exactly as before — the harness's own tool result is what changes.
        emit({
          type: INTERACTION_REQUEST,
          kind: String(record.method),
          requestId: String(record.id),
          method: String(record.method),
          title: typeof record.title === "string" ? record.title : null,
          optionCount: Array.isArray(record.options) ? record.options.length : null,
          declinedWith: "cancelled",
        });
        write({ type: "extension_ui_response", id: record.id, cancelled: true });
      }
      return;
    }
    if (record.type === "response") {
      const waiting = pending.get(record.id);
      if (!waiting) return;
      pending.delete(record.id);
      clearTimeout(waiting.timer);
      if (record.success === false) waiting.reject(new Error(String(record.error ?? "rpc-failed")));
      else waiting.resolve(record.data ?? null);
      return;
    }
    emit(record);
  }

  function handleLine(line: string): void {
    const text = line.replace(/\r$/, "");
    if (!text) return;
    let record;
    try {
      record = JSON.parse(text);
    } catch (error) {
      log("warn", "rpc-frame", String(error instanceof Error ? error.message : error));
      return;
    }
    if (record && typeof record === "object") handleRecord(record);
  }

  child.stdout?.setEncoding?.("utf8");
  child.stdout?.on("data", (chunk: any) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      handleLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  });
  child.stderr?.setEncoding?.("utf8");
  child.stderr?.on("data", (chunk: any) => {
    stderr = `${stderr}${chunk}`.slice(-STDERR_CAP);
  });
  child.stdin?.on?.("error", (error: any) => log("warn", "rpc-stdin", String(error instanceof Error ? error.message : error)));
  child.on("error", (error: any) => log("warn", "rpc-spawn", String(error instanceof Error ? error.message : error)));
  child.on("exit", (code: number | null, signal: string | null) => {
    exited = { code, signal };
    for (const [, waiting] of pending) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error(`rpc-exit ${code ?? signal ?? ""}`.trim()));
    }
    pending.clear();
    for (const listener of [...exitListeners]) listener(exited);
  });

  function command(type: string, payload: Record<string, any> = {}, { timeoutMs = handshakeMs }: { timeoutMs?: number } = {}): Promise<any> {
    if (exited) return Promise.reject(new Error(`rpc-exit ${exited.code ?? exited.signal ?? ""}`.trim()));
    const id = `req-${(seq += 1)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`rpc-timeout ${type}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      if (!write({ id, type, ...payload })) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error("rpc-stdin-closed"));
      }
    });
  }

  return {
    mode: "rpc",
    /** The harness takes a steer mid-turn. */
    steerMode: "native",
    pid: child.pid ?? null,
    session,
    exited: () => exited,
    kill: (signal: string) => child.kill(signal as NodeJS.Signals),
    stderrTail: (limit: number = 1024) => stderr.slice(-limit),
    write,
    command,
    onEvent: (listener: (record: any) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onExit: (listener: (exited: any) => void) => {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    state: (options?: any) => command("get_state", {}, options),
    prompt: async ({ text, images }: { text: string; images?: any[] }) => {
      const data = await command("prompt", { message: text, ...(images?.length ? { images } : {}) });
      return data?.disposition ?? "started";
    },
    steer: async ({ text, images }: { text: string; images?: any[] }) => {
      const data = await command("steer", { message: text, ...(images?.length ? { images } : {}) });
      return data?.disposition ?? "queued";
    },
    abort: () => command("abort"),
    close: async () => {
      if (exited) return;
      await Promise.race([command("abort").catch(() => {}), new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
      try {
        child.stdin?.end();
      } catch {}
      try {
        child.kill("SIGTERM");
      } catch {}
      await new Promise<void>((resolve) => {
        if (exited) return resolve();
        const timer = setTimeout(resolve, 5_000);
        exitListeners.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

// Images travel as image blocks, each carrying its source path: a worker whose carrier is a
// file (opencode) uses the path, the rest use the base64. Non-images are only appended here
// when the caller has no template to name them: a prompt built from message.md already lists
// them. An attachment that cannot travel as media — unreadable file, unknowable mime — demotes
// to its path in the text whatever includeText says: it never vanishes silently.
export function expandAttachments({ prompt, attachments, includeText = true }: { prompt: string; attachments?: any[]; includeText?: boolean }) {
  const images: any[] = [];
  const others: string[] = [];
  const demoted: string[] = [];
  for (const file of attachments ?? []) {
    if (!file?.path) continue;
    const mime = String(file.mime ?? "");
    if (mime.startsWith("image/") || file.kind === "image") {
      const mimeType = mime.startsWith("image/") ? mime : mimeForExt(extname(file.path).replace(/^\./, ""));
      if (!mimeType) {
        demoted.push(file.path);
        continue;
      }
      try {
        images.push({ type: "image", data: readFileSync(file.path).toString("base64"), mimeType, path: file.path });
      } catch {
        demoted.push(file.path);
      }
      continue;
    }
    others.push(file.path);
  }
  let text: string = includeText && others.length ? `${prompt}\n\n${others.join("\n")}` : prompt;
  if (demoted.length) text = `${text}\n\n${demoted.join("\n")}`;
  return { text, images };
}
