import type { SessionState } from "./opencode-protocol.ts";
import { createOpenCodeSessionFacade } from "./opencode-session.ts";
import { createOpencodeManagerApi } from "./opencode-api.ts";
import { createOpencodeEvents } from "./opencode-events.ts";
import { pumpSse } from "./opencode-sse.ts";
import { readStartup } from "./opencode-startup.ts";
import {
  SERVER_STARTUP_MS,
  SSE_BACKOFF_MAX_MS,
  SSE_BACKOFF_START_MS,
  STDERR_CAP,
  STOP_GRACE_MS,
} from "./opencode-protocol.ts";
import { spawn as spawnProcess, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { errorMessage } from "../../domain/shared/errors.ts";
import type {
  WorkerExit,
  WorkerFactoryOptions,
  WorkerHandle,
} from "../../application/contracts/runtime.ts";
import type { OpencodeManagerApi } from "./opencode-api.ts";
import type { OpenCodeSessionContext } from "./opencode-session.ts";
import type { WorkerListener } from "./types.ts";

interface OpencodeResponse {
  ok?: boolean;
  status?: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
  body?: { getReader?: () => { read(): Promise<{ value?: Uint8Array; done?: boolean }> } } | null;
}

type OpencodeFetch = (url: string, init?: RequestInit) => Promise<OpencodeResponse>;

/**
 * OpenCode server client: one private `opencode serve` per bot, one HTTP session per key.
 *
 * The server owns the sessions and pushes events on `/api/event` (SSE), including turns
 * it starts itself (a subagent waking its parent). Core sees the same frames an ACP
 * worker emits, so the existing synthetic delivery path keeps working unchanged.
 *
 * Wire facts (OpenCode v2, experimental API):
 * - stdout: `server listening on http://127.0.0.1:PORT` and `server password <secret>`
 * - auth: HTTP Basic, user `opencode`, that password
 * - `POST /api/session` `{id?, title?}` — omit `id` to let OpenCode mint one; supply `id` to resume
 * - `POST /api/session/{id}/prompt` `{text, files?, delivery?}`, `POST .../interrupt`
 * - `GET /api/event`: `data: {"type":"…","data":{…}}` frames
 */

export function createOpencodeServerManager({
  bin = "opencode",
  cwd,
  env = {},
  log = () => {},
  deps = {},
  idleMs = 3 * 60 * 60 * 1000,
  startupMs = SERVER_STARTUP_MS,
  now = () => Date.now(),
}: WorkerFactoryOptions = {}): OpencodeManagerApi {
  const spawn = (deps.spawn as typeof spawnProcess | undefined) ?? spawnProcess;
  const fetchImpl: OpencodeFetch = (deps.fetch as OpencodeFetch | undefined) ?? fetch;
  const id = `opencode-server-${randomUUID().slice(0, 8)}`;
  /** Turn env is per-key; the server process is per-bot, so per-turn identity must not leak in. */
  const serverEnv = { ...process.env, ...env };
  for (const name of [
    "AGENT_RELAY_KEY",
    "AGENT_RELAY_CONVERSATION_ID",
    "AGENT_RELAY_LOOP_ROUND_ID",
    "AGENT_RELAY_SELF_CHAIN",
    "AGENT_RELAY_CHANNEL",
    "AGENT_RELAY_THREAD",
  ])
    delete serverEnv[name];

  /** Sessions relay created or resumed. Child and TUI sessions are never in here. */
  const ownedSessions = new Set<string>();
  /** sessionId → runtime sessionState; listeners belong to the current facade. */
  const sessions = new Map<string, SessionState>();
  /** `${sessionId}\0${assistantMessageID}` already emitted at least once. */
  const seenMessages = new Set<string>();

  let proc: ChildProcessByStdio<null, Readable, Readable> | null = null;
  let url: string | null = null;
  let auth: string | null = null;
  let exited: { code: number | null; signal: string | null } | null = null;
  let ready: Promise<string> | null = null;
  let stopPromise: Promise<void> | null = null;
  let stderr = "";
  let generation = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let sse: { controller: AbortController } | null = null;
  let sseTimer: ReturnType<typeof setTimeout> | null = null;
  let sseDelay = SSE_BACKOFF_START_MS;

  const api = createOpencodeManagerApi({
    id,
    get proc() {
      return proc;
    },
    get url() {
      return url;
    },
    get exited() {
      return exited;
    },
    busy,
    get stderr() {
      return stderr;
    },
    newSessionId,
    open,
    sessionWorker,
    stopServer,
  });

  function newSessionId() {
    return `ses_${randomUUID().replaceAll("-", "")}`;
  }

  function sessionEntry(sessionId: string): SessionState {
    let sessionState = sessions.get(sessionId);
    if (!sessionState) {
      sessionState = {
        sessionId,
        key: null,
        openedGeneration: -1,
        promptBusy: false,
        wake: false,
        executing: false,
        aborting: false,
        turn: null,
        listeners: new Set<WorkerListener>(),
        exitListeners: new Set<(exited: WorkerExit) => void>(),
        waiters: new Set<(value?: boolean) => void>(),
        toolNames: new Map<string, string | null>(),
        lastActivityEmittedAt: 0,
      };
      sessions.set(sessionId, sessionState);
    }
    return sessionState;
  }

  function busy() {
    for (const sessionState of sessions.values()) {
      if (sessionState.promptBusy || sessionState.executing || sessionState.wake) return true;
    }
    return false;
  }

  function armIdle() {
    if (!Number.isFinite(idleMs) || idleMs <= 0) return;
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (busy()) {
        armIdle();
        return;
      }
      void stopServer("idle").catch((error) =>
        log("warn", "opencode-server-idle", errorMessage(error)),
      );
    }, idleMs);
    idleTimer.unref?.();
  }

  function clearIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  }

  const { touch, emitFor, settleWaiters, finishTurn, handleSseBlock } = createOpencodeEvents({
    ownedSessions,
    sessions,
    seenMessages,
    now,
    armIdle,
    log,
  });

  async function openSse() {
    if (!url || !auth) throw new Error("opencode-server-not-ready");
    const controller = new AbortController();
    const response = await fetchImpl(`${url}/api/event`, {
      headers: { authorization: auth },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`opencode-server-sse ${response.status}`);
    if (!response.body?.getReader) throw new Error("opencode-server-sse no-body");
    sse = { controller };
    sseDelay = SSE_BACKOFF_START_MS;
    void pumpSse(response, handleSseBlock)
      .then(() => {
        // The server closed a healthy stream (not an abort): resubscribe.
        if (!controller.signal.aborted) scheduleReconnect();
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        log("warn", "opencode-server-sse", errorMessage(error));
        scheduleReconnect();
      })
      .finally(() => {
        if (sse?.controller === controller) sse = null;
      });
  }

  function scheduleReconnect() {
    if (sseTimer || stopPromise || !proc || exited) return;
    const delay = sseDelay;
    sseDelay = Math.min(sseDelay * 2, SSE_BACKOFF_MAX_MS);
    sseTimer = setTimeout(() => {
      sseTimer = null;
      if (stopPromise || !proc || exited) return;
      openSse().catch((error) => {
        log("warn", "opencode-server-reconnect", errorMessage(error));
        scheduleReconnect();
      });
    }, delay);
    sseTimer.unref?.();
  }

  async function request(
    method: string,
    path: string,
    body?: unknown,
    { timeoutMs = 30_000 }: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    if (!url || !auth) throw new Error("opencode-server-not-ready");
    const controller = new AbortController();
    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;
    try {
      const response = await fetchImpl(`${url}${path}`, {
        method,
        headers: {
          authorization: auth,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        const hint = response.status === 401 ? " auth" : "";
        throw new Error(
          `opencode-server-${response.status}${hint} ${method} ${path} ${text.slice(0, 200)}`.trim(),
        );
      }
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function markExited(record: { code: number | null; signal: string | null }): void {
    if (exited) return;
    exited = record;
    clearIdle();
    for (const sessionState of sessions.values()) {
      sessionState.promptBusy = false;
      sessionState.executing = false;
      sessionState.turn = null;
      settleWaiters(sessionState);
      for (const listener of [...sessionState.exitListeners]) {
        try {
          listener(record);
        } catch (error) {
          log("warn", "opencode-server-exit-listener", errorMessage(error));
        }
      }
    }
    // The server is gone; ownership is re-established when the next message resumes a session.
    sessions.clear();
    ownedSessions.clear();
  }

  function attachProcess(child: ChildProcessByStdio<null, Readable, Readable>): void {
    proc = child;
    generation += 1;
    exited = null;
    stderr = "";
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk: unknown) => {
      stderr = `${stderr}${String(chunk)}`.slice(-STDERR_CAP);
    });
    child.on("error", (error: unknown) =>
      log("warn", "opencode-server-spawn", String(error instanceof Error ? error.message : error)),
    );
    child.on("exit", (code: number | null, signal: string | null) => {
      if (proc !== child) return;
      proc = null;
      url = null;
      auth = null;
      ready = null;
      if (sseTimer) clearTimeout(sseTimer);
      sseTimer = null;
      const active = sse;
      sse = null;
      active?.controller?.abort();
      markExited({ code, signal });
    });
  }

  async function start(): Promise<string> {
    const child = spawn(bin, ["serve", "--hostname=127.0.0.1", "--port=0"], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: serverEnv,
    }) as ChildProcessByStdio<null, Readable, Readable>;
    attachProcess(child);
    let startup: { url: string | null; password: string | null };
    try {
      startup = await readStartup(child, startupMs);
    } catch (error) {
      try {
        child.kill("SIGKILL");
      } catch {}
      proc = null;
      markExited({ code: null, signal: "startup" });
      throw error;
    }
    url = startup.url;
    auth = `Basic ${Buffer.from(`opencode:${startup.password}`).toString("base64")}`;
    // Prove the password works before the first turn; a bad read ends as E2001, not E3001.
    try {
      await request("GET", "/api/info", undefined, { timeoutMs: startupMs });
      await openSse();
    } catch (error) {
      url = null;
      auth = null;
      try {
        child.kill("SIGTERM");
      } catch {}
      proc = null;
      markExited({ code: null, signal: "auth" });
      throw error;
    }
    log("info", "opencode-server", `spawned ${bin} pid=${child.pid ?? "?"} url=${url}`);
    armIdle();
    return url as string;
  }

  function ensureReady(): Promise<string> {
    if (ready) return ready;
    if (stopPromise) return stopPromise.then(() => ensureReady());
    const current = start();
    ready = current;
    current.catch(() => {
      if (ready === current) ready = null;
    });
    return current;
  }

  function stopServer(reason: string = "closed"): Promise<void> {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (sseTimer) clearTimeout(sseTimer);
      sseTimer = null;
      const active = sse;
      sse = null;
      active?.controller?.abort();
      const child = proc;
      proc = null;
      url = null;
      auth = null;
      ready = null;
      if (child) {
        let exitedChild = false;
        const done = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, STOP_GRACE_MS);
          child.once("exit", () => {
            exitedChild = true;
            clearTimeout(timer);
            resolve();
          });
        });
        try {
          child.kill("SIGTERM");
        } catch {}
        await done;
        if (!exitedChild) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }
      markExited({ code: null, signal: reason });
    })().finally(() => {
      stopPromise = null;
    });
    return stopPromise;
  }

  async function open({
    sessionId = null,
    resumeSessionId = null,
    key = null,
    title = null,
  }: {
    sessionId?: string | null;
    resumeSessionId?: string | null;
    key?: unknown;
    title?: string | null;
  } = {}): Promise<{ sessionId: string; managerId: string }> {
    await ensureReady();
    // No id from the DB: let OpenCode mint one (POST without id), then persist what it returns.
    if (!sessionId) {
      const created = await request("POST", "/api/session", {
        ...(title ? { title } : {}),
      });
      const createdRecord =
        created && typeof created === "object" ? (created as Record<string, unknown>) : {};
      const data =
        createdRecord.data && typeof createdRecord.data === "object"
          ? (createdRecord.data as Record<string, unknown>)
          : {};
      const idValue = data.id ?? null;
      if (!idValue) throw new Error("opencode-server create returned no session id");
      const id = String(idValue);
      const sessionState = sessionEntry(id);
      if (key) sessionState.key = key;
      sessionState.openedGeneration = generation;
      ownedSessions.add(id);
      log("info", "opencode-session", `key=${key ?? "-"} session=${id} resumed=false`);
      return { sessionId: id, managerId: id };
    }
    const sessionState = sessionEntry(sessionId);
    if (key) sessionState.key = key;
    if (sessionState.openedGeneration !== generation) {
      const created = await request("POST", "/api/session", {
        id: sessionId,
        ...(title ? { title } : {}),
      });
      const createdRecord =
        created && typeof created === "object" ? (created as Record<string, unknown>) : {};
      const data =
        createdRecord.data && typeof createdRecord.data === "object"
          ? (createdRecord.data as Record<string, unknown>)
          : {};
      const createdId = data.id == null ? sessionId : String(data.id);
      if (createdId !== sessionId)
        throw new Error(`opencode-server session id mismatch ${createdId}`);
      sessionState.openedGeneration = generation;
      ownedSessions.add(sessionId);
      log(
        "info",
        "opencode-session",
        `key=${key ?? "-"} session=${sessionId} resumed=${Boolean(resumeSessionId)}`,
      );
    }
    return { sessionId, managerId: id };
  }

  const sessionFacade = createOpenCodeSessionFacade({
    id,
    get proc() {
      return proc;
    },
    get exited() {
      return exited;
    },
    get generation() {
      return generation;
    },
    log,
    open,
    sessionEntry,
    sessions,
    ownedSessions,
    touch,
    emitFor,
    request,
    finishTurn,
    armIdle,
    stderrTail: (limit: number) => api.stderrTail(limit),
  } as OpenCodeSessionContext);
  function sessionWorker(
    sessionId: string | null = null,
    key: unknown = null,
    opts: { resumeSessionId?: string | null; title?: string | null } = {},
  ): WorkerHandle {
    return sessionFacade.sessionWorker(sessionId, key, opts);
  }

  return api;
}
