import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { HANDSHAKE_MS, STDERR_CAP, contentOf } from "./acp.ts";
import type { AcpPoolOptions, PendingEntry, PoolSlot } from "./acp-pool-types.ts";
import type { WorkerExit } from "../../application/contracts/runtime.ts";
import type { WorkerListener, WorkerRecord } from "./types.ts";
import { createAcpPoolApi } from "./acp-pool-api.ts";
import { createAcpPoolFrames } from "./acp-pool-frames.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export function createAcpPool({
  kind,
  bin,
  session: _legacySession = null,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  handshakeMs = HANDSHAKE_MS,
  args = null,
  defaultArgs,
  handshake,
  promptCompleteMethods = ["session/prompt_complete"],
  /** External byKey map shared across pools (key → { poolId, sessionId }). */
  byKey = null,
  poolId = null,
}: AcpPoolOptions) {
  void _legacySession;
  if (!kind) throw new Error("acp pool requires kind");
  if (typeof handshake !== "function") throw new Error("acp pool requires handshake");

  const spawn = deps.spawn ?? spawnProcess;
  const maxSessions = Number(deps.maxSessions ?? 3);
  const maxAgeMs = Number(deps.maxAgeMs ?? 4 * 3_600_000);
  /** A slot between open() and prompt() belongs to this acquire, not to recycling. */
  const CLAIM_TTL_MS = 60_000;
  const completeMethods = new Set(promptCompleteMethods);
  const id = poolId ?? `pool-${kind}-${randomUUID().slice(0, 8)}`;

  const pool: {
    kind: string;
    bin: string;
    pid: number | null;
    openedAt: number;
    slots: Map<string, PoolSlot>;
    childToParent: Map<string, string>;
    maxSessions: number;
    maxAgeMs: number;
  } = {
    kind,
    bin,
    pid: null,
    openedAt: 0,
    slots: new Map<string, PoolSlot>(),
    childToParent: new Map<string, string>(),
    maxSessions,
    maxAgeMs,
  };

  const pending = new Map<number, PendingEntry>();
  /** One warning per (session, reason): a drop storm must not become a log storm. */
  const droppedOnce = new Map<string, Set<string>>();
  const exitListeners = new Set<(exited: WorkerExit) => void>();
  const globalListeners = new Set<WorkerListener>();
  let child: ChildProcessWithoutNullStreams | null = null;
  let buffer = "";
  let stderr = "";
  let seq = 0;
  let exited: { code: number | null; signal: string | null } | null = null;
  let ready: Promise<boolean> | null = null;
  let supportsClose = false;
  let steeringSupported = false;
  let closed = false;
  let pendingOpens = 0;

  const { resolveParentSessionId, handleLine, settleTurn } = createAcpPoolFrames({
    pool,
    completeMethods,
    pending,
    write,
    emitFor,
    log,
    droppedOnce,
  });
  void resolveParentSessionId;

  function write(record: Record<string, unknown>): boolean {
    if (exited || !child?.stdin?.writable) return false;
    child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  function request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = handshakeMs,
  ): Promise<Record<string, unknown> | null> {
    if (exited)
      return Promise.reject(new Error(`acp-exit ${exited.code ?? exited.signal ?? ""}`.trim()));
    const reqId = (seq += 1);
    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
    return new Promise<Record<string, unknown> | null>((resolve, reject) => {
      const timer = bounded
        ? setTimeout(() => {
            pending.delete(reqId);
            reject(new Error(`acp-timeout ${method}`));
          }, timeoutMs)
        : null;
      pending.set(reqId, { resolve, reject, timer, method });
      if (!write({ jsonrpc: "2.0", id: reqId, method, params })) {
        if (timer) clearTimeout(timer);
        pending.delete(reqId);
        reject(new Error("acp-stdin-closed"));
      }
    });
  }

  function notify(method: string, params: Record<string, unknown> = {}): boolean {
    return write({ jsonrpc: "2.0", method, params });
  }

  function emitFor(sessionId: string | null | undefined, record: WorkerRecord): void {
    const slot = sessionId ? pool.slots.get(sessionId) : undefined;
    if (slot) {
      for (const listener of slot.listeners) {
        try {
          listener(record);
        } catch (error) {
          log("warn", "acp-pool-listener", errorMessage(error));
        }
      }
    }
    for (const listener of globalListeners) {
      try {
        listener({ sessionId, ...record });
      } catch (error) {
        log("warn", "acp-pool-global", errorMessage(error));
      }
    }
  }

  function ensureSlot(sessionId: string, key: unknown = null): PoolSlot {
    let slot = pool.slots.get(sessionId);
    if (!slot) {
      slot = {
        key,
        idleSince: Date.now(),
        promptBusy: false,
        promptGeneration: 0,
        turnOpen: false,
        firstContentAt: null,
        lastActivityAt: null,
        running: false,
        wake: false,
        assistantText: "",
        turnHadText: false,
        listeners: new Set<WorkerListener>(),
        /** Resolved when the slot settles (terminal, cancel, or process exit). */
        settleWaiters: new Set<() => void>(),
      };
      pool.slots.set(sessionId, slot);
    } else if (key && !slot.key) {
      slot.key = key;
    }
    return slot;
  }

  function ensureProcess() {
    if (ready) return ready;
    if (closed) return Promise.reject(new Error("acp-pool-closed"));
    child = spawn(bin, args ?? defaultArgs, {
      cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    }) as ChildProcessWithoutNullStreams;
    pool.pid = child.pid ?? null;
    pool.openedAt = Date.now();
    exited = null;

    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk: unknown) => {
      stderr = `${stderr}${String(chunk)}`.slice(-STDERR_CAP);
    });
    child.stdin?.on?.("error", (error: unknown) =>
      log("warn", "acp-pool-stdin", String(error instanceof Error ? error.message : error)),
    );
    child.on("error", (error: unknown) =>
      log("warn", "acp-pool-spawn", String(error instanceof Error ? error.message : error)),
    );
    child.on("exit", (code: number | null, signal: string | null) => {
      exited = { code, signal };
      for (const [, waiting] of pending) {
        if (waiting.timer) clearTimeout(waiting.timer);
        waiting.reject(new Error(`acp-exit ${code ?? signal ?? ""}`.trim()));
      }
      pending.clear();
      for (const listener of [...exitListeners]) listener(exited);
    });
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk: unknown) => {
      buffer += String(chunk);
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        handleLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
      }
    });

    ready = (async () => {
      const result = await handshake({
        request,
        notify,
        log,
        cwd: cwd ?? process.cwd(),
        resumeSessionId: null,
        setSessionId: () => {},
        pool: true,
      });
      // Handshake may return the initialize result; capabilities live under agentCapabilities.
      if (result && typeof result === "object") {
        const caps = (
          result.agentCapabilities && typeof result.agentCapabilities === "object"
            ? result.agentCapabilities
            : result
        ) as Record<string, unknown>;
        const sessionCaps =
          caps.sessionCapabilities && typeof caps.sessionCapabilities === "object"
            ? (caps.sessionCapabilities as Record<string, unknown>)
            : {};
        const topCaps =
          result.sessionCapabilities && typeof result.sessionCapabilities === "object"
            ? (result.sessionCapabilities as Record<string, unknown>)
            : {};
        supportsClose = Boolean(sessionCaps.close ?? topCaps.close);
        const meta =
          result._meta && typeof result._meta === "object"
            ? (result._meta as Record<string, unknown>)
            : {};
        const steering =
          meta.steering && typeof meta.steering === "object"
            ? (meta.steering as Record<string, unknown>)
            : {};
        steeringSupported = Boolean(steering.supported);
      }
      return true;
    })();
    return ready;
  }

  async function open({
    resumeSessionId = null,
    key = null,
  }: { resumeSessionId?: string | null; key?: unknown } = {}): Promise<{
    sessionId: string;
    poolId: string;
  }> {
    pendingOpens += 1;
    try {
      if (pool.slots.size >= maxSessions && !resumeSessionId) {
        throw new Error(`acp-pool-full maxSessions=${maxSessions}`);
      }
      await ensureProcess();
      // If resuming an already-open slot, reuse.
      if (resumeSessionId && pool.slots.has(resumeSessionId)) {
        const slot = pool.slots.get(resumeSessionId)!;
        if (key) slot.key = key;
        slot.idleSince = Date.now();
        slot.claimedAt = Date.now();
        if (byKey && key) byKey.set(key, { poolId: id, sessionId: resumeSessionId });
        return { sessionId: resumeSessionId, poolId: id };
      }
      let sessionId = null;
      if (resumeSessionId) {
        const loaded = await request("session/load", {
          cwd: cwd ?? process.cwd(),
          sessionId: resumeSessionId,
          mcpServers: [],
        }).catch((error) => {
          log("warn", "acp-pool-load", String(error instanceof Error ? error.message : error));
          return null;
        });
        if (loaded && !loaded.error) {
          const loadedSession =
            loaded.session && typeof loaded.session === "object"
              ? (loaded.session as Record<string, unknown>)
              : {};
          sessionId = String(loaded.sessionId ?? loadedSession.sessionId ?? resumeSessionId);
        } else {
          log("warn", "acp-pool-load-fallback-new", resumeSessionId);
        }
      }
      if (!sessionId) {
        // Prefer harness-specific session/new via handshake helper shape.
        const created = await request("session/new", {
          cwd: cwd ?? process.cwd(),
          mcpServers: [],
          ...(kind === "grok" ? { _meta: { yoloMode: true } } : {}),
        });
        const createdSession =
          created?.session && typeof created.session === "object"
            ? (created.session as Record<string, unknown>)
            : {};
        const rawId = created?.sessionId ?? createdSession.sessionId ?? null;
        sessionId = rawId == null ? null : String(rawId);
      }
      if (!sessionId) throw new Error("acp pool open returned no sessionId");
      ensureSlot(sessionId, key).claimedAt = Date.now();
      if (byKey && key) byKey.set(key, { poolId: id, sessionId });
      return { sessionId, poolId: id };
    } finally {
      pendingOpens -= 1;
    }
  }

  const api = createAcpPoolApi({
    id,
    kind,
    pool,
    byKey,
    CLAIM_TTL_MS,
    open,
    ensureProcess,
    request,
    notify,
    log,
    emitFor,
    settleTurn,
    contentOf,
    ensureSlot,
    exitListeners,
    globalListeners,
    getSupportsClose: () => supportsClose,
    getSteeringSupported: () => steeringSupported,
    getExited: () => exited,
    getStderr: () => stderr,
    getChild: () => child,
    getPendingOpens: () => pendingOpens,
    setClosed: (value: boolean) => {
      closed = value;
    },
    setReady: (value: Promise<boolean> | null) => {
      ready = value;
    },
    setChild: (value: ChildProcessWithoutNullStreams | null) => {
      child = value;
    },
  });

  return api;
}
