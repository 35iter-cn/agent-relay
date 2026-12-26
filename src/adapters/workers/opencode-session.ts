import type { Log } from "../../application/contracts/config.ts";
import { ABORT_SETTLE_MS, filesOf } from "./opencode-protocol.ts";
import type { SessionState } from "./opencode-protocol.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type {
  WorkerExit,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener, WorkerRecord } from "./types.ts";

export interface OpenCodeSessionContext {
  id: string;
  log: Log;
  proc: { pid?: number; kill(signal?: NodeJS.Signals | number): unknown } | null;
  exited: { code: number | null; signal: string | null } | null;
  generation: number;
  open: (opts: {
    sessionId?: string | null;
    resumeSessionId?: string | null;
    key?: unknown;
    title?: string | null;
  }) => Promise<{ sessionId: string; managerId?: string }>;
  sessionEntry: (sessionId: string) => SessionState;
  sessions: Map<string, SessionState>;
  ownedSessions: Set<string>;
  touch: (sessionState: SessionState, opts?: { activity?: boolean }) => void;
  emitFor: (sessionState: SessionState, record: WorkerRecord) => void;
  request: (
    method: string,
    path: string,
    body?: unknown,
    opts?: { timeoutMs?: number },
  ) => Promise<unknown>;
  finishTurn: (sessionState: SessionState, reason: string) => void;
  armIdle: () => void;
  stderrTail: (limit: number) => string;
}

export function createOpenCodeSessionFacade(ctx: OpenCodeSessionContext) {
  const {
    id,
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
    stderrTail,
  } = ctx;

  function sessionWorker(
    sessionId: string | null = null,
    key: unknown = null,
    {
      resumeSessionId = null,
      title = null,
    }: { resumeSessionId?: string | null; title?: string | null } = {},
  ): WorkerHandle {
    let resolvedId: string | null = sessionId;
    if (resolvedId) {
      const held = sessionEntry(resolvedId);
      if (key) held.key = key;
    }
    let openedGeneration = -1;
    let opening: Promise<{ sessionId: string; managerId?: string }> | null = null;
    const earlyListeners = new Set<WorkerListener>();
    const earlyExitListeners = new Set<(exited: WorkerExit) => void>();
    const readyFor = (): Promise<{ sessionId: string; managerId?: string }> => {
      if (!opening) {
        opening = open({
          sessionId: resolvedId,
          resumeSessionId,
          key,
          title: title ?? (typeof key === "string" ? key : null),
        }).then((result) => {
          resolvedId = result.sessionId;
          const sessionState = sessionEntry(resolvedId);
          if (key) sessionState.key = key;
          for (const listener of earlyListeners) sessionState.listeners.add(listener);
          for (const listener of earlyExitListeners) sessionState.exitListeners.add(listener);
          earlyListeners.clear();
          earlyExitListeners.clear();
          openedGeneration = ctx.generation;
          return result;
        });
      }
      return opening;
    };
    const live = (): SessionState => {
      if (!resolvedId) throw new Error("opencode session not opened");
      return sessionEntry(resolvedId);
    };

    function waitSettled(timeoutMs: number = 30_000): Promise<boolean> {
      const current = resolvedId ? sessions.get(resolvedId) : null;
      if (!current || (!current.promptBusy && !current.executing)) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (value: boolean = false) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          current.waiters.delete(finish);
          resolve(value);
        };
        const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
        timer.unref?.();
        current.waiters.add(finish);
      });
    }

    return {
      mode: "http",
      kind: "opencode",
      steerMode: "native",
      get pid() {
        return ctx.proc?.pid ?? null;
      },
      poolId: id,
      get acpSessionId() {
        return resolvedId;
      },
      session: key,
      exited: () =>
        Boolean(ctx.exited) || (openedGeneration >= 0 && openedGeneration !== ctx.generation),
      kill: (signal: string) => {
        try {
          ctx.proc?.kill(signal as NodeJS.Signals);
        } catch {}
      },
      stderrTail: (limit: number = 1024) => stderrTail(limit),
      command: async () => {
        await readyFor();
        return { sessionId: resolvedId };
      },
      onEvent: (listener: WorkerListener) => {
        if (resolvedId && openedGeneration >= 0) {
          const sessionState = live();
          sessionState.listeners.add(listener);
          return () => sessionState.listeners.delete(listener);
        }
        earlyListeners.add(listener);
        return () => earlyListeners.delete(listener);
      },
      onExit: (listener: (exited: WorkerExit) => void) => {
        if (resolvedId && openedGeneration >= 0) {
          const sessionState = live();
          sessionState.exitListeners.add(listener);
          return () => sessionState.exitListeners.delete(listener);
        }
        earlyExitListeners.add(listener);
        return () => earlyExitListeners.delete(listener);
      },
      state: async (): Promise<WorkerStateSnapshot> => {
        await readyFor();
        const sessionState = live();
        return {
          sessionId: resolvedId,
          isStreaming: Boolean(sessionState.promptBusy || sessionState.executing),
          messageCount: 0,
          pendingMessageCount: 0,
        };
      },
      prompt: async ({ text, images }: WorkerPromptInput): Promise<string> => {
        await readyFor();
        const sessionState = live();
        sessionState.promptBusy = true;
        sessionState.aborting = false;
        sessionState.turn = null;
        touch(sessionState);
        emitFor(sessionState, { type: "turn_waiting" });
        const body: Record<string, unknown> = { text: String(text ?? "") };
        const files = filesOf(images);
        if (files.length) body.files = files;
        try {
          await request("POST", `/api/session/${resolvedId}/prompt`, body);
        } catch (error) {
          sessionState.promptBusy = false;
          sessionState.executing = false;
          throw error;
        }
        return "started";
      },
      steer: async ({ text, images }: WorkerPromptInput): Promise<string | null> => {
        await readyFor();
        const sessionState = live();
        const body: Record<string, unknown> = { text: String(text ?? "") };
        const files = filesOf(images);
        if (files.length) body.files = files;
        if (!sessionState.promptBusy && !sessionState.executing) {
          await request("POST", `/api/session/${resolvedId}/prompt`, body);
          return "started";
        }
        try {
          await request("POST", `/api/session/${resolvedId}/prompt`, {
            ...body,
            delivery: "steer",
          });
          return "steered";
        } catch (error) {
          log("warn", "opencode-steer", errorMessage(error));
          return null;
        }
      },
      abort: async () => {
        try {
          await readyFor();
        } catch {
          return { ok: true };
        }
        const sessionState = live();
        sessionState.aborting = true;
        try {
          await request("POST", `/api/session/${resolvedId}/interrupt`, undefined, {
            timeoutMs: 15_000,
          });
        } catch (error) {
          log("warn", "opencode-abort", errorMessage(error));
        }
        const settled = await waitSettled(ABORT_SETTLE_MS);
        if (!settled) finishTurn(sessionState, "aborted");
        return { ok: true };
      },
      waitSettled,
      hasOtherRunning: () => {
        const sessionState = resolvedId ? sessions.get(resolvedId) : null;
        return [...sessions.values()].some(
          (other) => other !== sessionState && (other.promptBusy || other.executing || other.wake),
        );
      },
      setWakeBusy: (busyValue: unknown) => {
        if (!resolvedId) return;
        const sessionState = live();
        sessionState.wake = Boolean(busyValue);
        if (sessionState.wake) touch(sessionState);
        else armIdle();
      },
      close: async () => {
        if (!resolvedId) {
          earlyListeners.clear();
          earlyExitListeners.clear();
          armIdle();
          return;
        }
        const sessionState = live();
        sessionState.listeners.clear();
        sessionState.exitListeners.clear();
        sessionState.wake = false;
        if (!sessionState.promptBusy && !sessionState.executing) {
          sessions.delete(resolvedId);
          ownedSessions.delete(resolvedId);
        }
        armIdle();
      },
    };
  }

  return { sessionWorker };
}
