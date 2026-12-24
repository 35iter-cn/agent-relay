import { ABORT_SETTLE_MS, filesOf } from "./opencode-protocol.ts";
import type { SessionState } from "./opencode-protocol.ts";

export function createOpenCodeSessionFacade(ctx: any) {
  const { id, log, open, sessionEntry, sessions, ownedSessions, touch, emitFor, request, finishTurn, armIdle, stderrTail } = ctx;

function sessionWorker(sessionId: any = null, key: any = null, { resumeSessionId = null, title = null }: { resumeSessionId?: any; title?: any } = {}) {
  /** Resolved after open(); null means "ask the server for a new id". */
  let resolvedId = sessionId;
  if (resolvedId) {
    const held = sessionEntry(resolvedId);
    if (key) held.key = key;
  }
  /** Server generation this facade was opened against; a restart makes an old facade exited. */
  let openedGeneration = -1;
  let opening: Promise<any> | null = null;
  const earlyListeners = new Set<(record: any) => void>();
  const earlyExitListeners = new Set<(exited: any) => void>();
  const readyFor = () => {
    if (!opening) {
      opening = open({ sessionId: resolvedId, resumeSessionId, key, title: title ?? key }).then((result: any) => {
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
  const live = () => {
    if (!resolvedId) throw new Error("opencode session not opened");
    return sessionEntry(resolvedId);
  };

  return {
    mode: "http",
    kind: "opencode",
    /** The server accepts a mid-turn prompt with `delivery: "steer"`. */
    steerMode: "native",
    get pid() {
      return ctx.proc?.pid ?? null;
    },
    /** Shared-process marker: core must interrupt this session, not SIGTERM the server. */
    poolId: id,
    get acpSessionId() {
      return resolvedId;
    },
    session: key,
    exited: () => Boolean(ctx.exited) || (openedGeneration >= 0 && openedGeneration !== ctx.generation),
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
    onEvent: (listener: (record: any) => void) => {
      if (resolvedId && openedGeneration >= 0) {
        const sessionState = live();
        sessionState.listeners.add(listener);
        return () => sessionState.listeners.delete(listener);
      }
      earlyListeners.add(listener);
      return () => earlyListeners.delete(listener);
    },
    onExit: (listener: (exited: any) => void) => {
      if (resolvedId && openedGeneration >= 0) {
        const sessionState = live();
        sessionState.exitListeners.add(listener);
        return () => sessionState.exitListeners.delete(listener);
      }
      earlyExitListeners.add(listener);
      return () => earlyExitListeners.delete(listener);
    },
    state: async () => {
      await readyFor();
      const sessionState = live();
      return {
        sessionId: resolvedId,
        isStreaming: Boolean(sessionState.promptBusy || sessionState.executing),
        messageCount: 0,
        pendingMessageCount: 0,
      };
    },
    prompt: async ({ text, images }: { text: string; images?: any[] }) => {
      await readyFor();
      const sessionState = live();
      sessionState.promptBusy = true;
      sessionState.aborting = false;
      sessionState.turn = null;
      touch(sessionState);
      emitFor(sessionState, { type: "turn_waiting" });
      const body: Record<string, any> = { text: String(text ?? "") };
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
    steer: async ({ text, images }: { text: string; images?: any[] }) => {
      await readyFor();
      const sessionState = live();
      const body: Record<string, any> = { text: String(text ?? "") };
      const files = filesOf(images);
      if (files.length) body.files = files;
      if (!sessionState.promptBusy && !sessionState.executing) {
        await request("POST", `/api/session/${resolvedId}/prompt`, body);
        return "started";
      }
      try {
        await request("POST", `/api/session/${resolvedId}/prompt`, { ...body, delivery: "steer" });
        return "steered";
      } catch (error) {
        log("warn", "opencode-steer", String(error instanceof Error ? error.message : error));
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
        await request("POST", `/api/session/${resolvedId}/interrupt`, undefined, { timeoutMs: 15_000 });
      } catch (error) {
        log("warn", "opencode-abort", String(error instanceof Error ? error.message : error));
      }
      const settled = await waitSettled(ABORT_SETTLE_MS);
      if (!settled) finishTurn(sessionState, "aborted");
      return { ok: true };
    },
    waitSettled,
    hasOtherRunning: () => {
      const sessionState = resolvedId ? sessions.get(resolvedId) : null;
      return [...sessions.values()].some((other) => other !== sessionState && (other.promptBusy || other.executing || other.wake));
    },
    setWakeBusy: (busyValue: any) => {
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
      // Nothing is running (core closes idle workers): drop the runtime slot. The next
      // message reopens the same session id, and the server still owns its history.
      if (!sessionState.promptBusy && !sessionState.executing) {
        sessions.delete(resolvedId);
        ownedSessions.delete(resolvedId);
      }
      armIdle();
    },
  };

  function waitSettled(timeoutMs: number = 30_000) {
    const current = resolvedId ? sessions.get(resolvedId) : null;
    if (!current || (!current.promptBusy && !current.executing)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: any) => {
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
}

  return { sessionWorker };
}
