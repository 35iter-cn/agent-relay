import type { AcpPoolApiContext, WorkerPromptInput } from "./acp-pool-types.ts";
import type {
  WorkerExit,
  WorkerHandle,
  WorkerStateSnapshot,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener } from "./types.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export function createAcpPoolApi(ctx: AcpPoolApiContext) {
  const api = {
    id: ctx.id,
    kind: ctx.kind,
    get pid() {
      return ctx.pool.pid;
    },
    get slots() {
      return ctx.pool.slots;
    },
    get openedAt() {
      return ctx.pool.openedAt;
    },
    get maxAgeMs() {
      return ctx.pool.maxAgeMs;
    },
    get maxSessions() {
      return ctx.pool.maxSessions;
    },
    get supportsClose() {
      return ctx.getSupportsClose();
    },
    /** True when the harness advertises `_meta.steering` (opencode does). */
    get supportsSteering() {
      return ctx.getSteeringSupported();
    },
    get bin() {
      return ctx.pool.bin;
    },
    get childToParent() {
      return ctx.pool.childToParent;
    },
    exited: () => Boolean(ctx.getExited()),
    stderrTail: (limit: number = 1024) => ctx.getStderr().slice(-limit),
    open: ctx.open,
    async prompt({
      sessionId,
      text,
      images,
    }: {
      sessionId: string;
      text: string;
      images?: WorkerPromptInput["images"];
    }): Promise<string> {
      await ctx.ensureProcess();
      const slot = sessionId == null ? undefined : ctx.pool.slots.get(String(sessionId));
      if (!slot) throw new Error(`acp-pool unknown session ${sessionId}`);
      slot.claimedAt = null;
      slot.assistantText = "";
      slot.turnOpen = false;
      slot.firstContentAt = null;
      slot.turnHadText = false;
      slot.promptBusy = true;
      slot.promptGeneration += 1;
      const promptGeneration = slot.promptGeneration;
      slot.running = true;
      slot.idleSince = null;
      ctx.emitFor(sessionId, { type: "turn_waiting" });
      const result = await ctx.request(
        "session/prompt",
        { sessionId, prompt: ctx.contentOf(text, images) },
        0,
      );
      if (
        ctx.pool.slots.get(String(sessionId)) !== slot ||
        slot.promptGeneration !== promptGeneration ||
        !slot.promptBusy
      ) {
        ctx.log("info", "stale-rpc-dropped", `${sessionId} ${promptGeneration}`);
        return "started";
      }
      const stopReason = String(result?.stopReason ?? result?.stop_reason ?? "end_turn");
      const meta =
        result && typeof result._meta === "object" ? (result._meta as Record<string, unknown>) : {};
      ctx.settleTurn(sessionId, stopReason, { via: "rpc", promptId: meta.promptId ?? null });
      return "started";
    },
    async steer({
      sessionId,
      text,
      images,
    }: {
      sessionId: string;
      text: string;
      images?: WorkerPromptInput["images"];
    }): Promise<string | null> {
      await ctx.ensureProcess();
      const slot = sessionId == null ? undefined : ctx.pool.slots.get(String(sessionId));
      if (!slot) throw new Error(`acp-pool unknown session ${sessionId}`);
      if (!slot.promptBusy) {
        await ctx.request("session/prompt", { sessionId, prompt: ctx.contentOf(text, images) }, 0);
        return "started";
      }
      const prompt = ctx.contentOf(text, images);
      if (ctx.getSteeringSupported()) {
        // Non-standard extension opencode advertises in `_meta.steering`.
        const result = await ctx.request("_session/steering", { sessionId, prompt }, 30_000);
        return result?.outcome === "injected" ? "steered" : null;
      }
      // ACP v1 allows one active prompt per session: a second `session/prompt` is
      // refused, not queued. Return null so core cancels or queues instead of
      // recording a delivery that never happened.
      ctx.log("warn", "steer-degraded", sessionId);
      return null;
    },
    /** Cancel notification only: the turn settles when the agent sends its terminal. */
    cancelSession(sessionId: string) {
      ctx.notify("session/cancel", { sessionId });
      return { ok: true };
    },
    waitSettled(sessionId: string, timeoutMs: number = 30_000) {
      const slot = sessionId == null ? undefined : ctx.pool.slots.get(String(sessionId));
      if (!slot) return Promise.resolve(true);
      if (!slot.running && !slot.promptBusy) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          slot.settleWaiters.delete(done);
          resolve(true);
        };
        const timer = setTimeout(
          () => {
            if (settled) return;
            settled = true;
            slot.settleWaiters.delete(done);
            resolve(false);
          },
          Math.max(1, timeoutMs),
        );
        timer.unref?.();
        slot.settleWaiters.add(done);
      });
    },
    hasOtherRunning(sessionId: string): boolean {
      return [...ctx.pool.slots.entries()].some(
        ([sid, slot]) => sid !== sessionId && (slot.running || slot.promptBusy || slot.wake),
      );
    },
    async state({ sessionId }: { sessionId?: unknown } = {}): Promise<WorkerStateSnapshot> {
      await ctx.ensureProcess();
      if (!sessionId) return { poolId: ctx.id, pid: ctx.pool.pid, slots: ctx.pool.slots.size };
      const slot = sessionId == null ? undefined : ctx.pool.slots.get(String(sessionId));
      return {
        sessionId: sessionId == null ? null : String(sessionId),
        poolId: ctx.id,
        isStreaming: Boolean(slot?.promptBusy),
        messageCount: 0,
        pendingMessageCount: 0,
      };
    },
    async closeSession(sessionId: string) {
      const slot = sessionId == null ? undefined : ctx.pool.slots.get(String(sessionId));
      if (!slot) return { sessionId, closed: false, supported: ctx.getSupportsClose() };
      if (ctx.byKey && slot.key) ctx.byKey.delete(slot.key);
      for (const [childId, parentId] of [...ctx.pool.childToParent.entries()]) {
        if (parentId === sessionId || childId === sessionId) ctx.pool.childToParent.delete(childId);
      }
      let closed = false;
      if (ctx.getSupportsClose()) {
        // session/close is a JSON-RPC request in ACP: wait for the agent before dropping the slot.
        closed = await ctx
          .request("session/close", { sessionId }, 5_000)
          .then(() => true)
          .catch((error: unknown) => {
            ctx.log("warn", "acp-pool-close", errorMessage(error));
            return false;
          });
      }
      ctx.pool.slots.delete(sessionId);
      return { sessionId, closed, supported: ctx.getSupportsClose() };
    },
    setWakeBusy(sessionId: string, busy: unknown): void {
      const slot = sessionId == null ? undefined : ctx.pool.slots.get(String(sessionId));
      if (slot) slot.wake = Boolean(busy);
    },
    busy() {
      if (ctx.getPendingOpens() > 0) return true;
      return [...ctx.pool.slots.values()].some(
        (slot) =>
          slot.running ||
          slot.promptBusy ||
          slot.wake ||
          Boolean(slot.claimedAt && Date.now() - slot.claimedAt < ctx.CLAIM_TTL_MS),
      );
    },
    async recycle() {
      for (const sid of [...ctx.pool.slots.keys()]) await api.closeSession(sid);
      return api.close();
    },
    async close() {
      ctx.setClosed(true);
      if (ctx.getExited() || !ctx.getChild()) {
        ctx.setReady(null);
        ctx.setChild(null);
        ctx.pool.pid = null;
        return;
      }
      try {
        ctx.getChild()?.stdin?.end();
      } catch {}
      try {
        ctx.getChild()?.kill("SIGTERM");
      } catch {}
      await new Promise<void>((resolve) => {
        if (ctx.getExited()) return resolve();
        const timer = setTimeout(resolve, 5_000);
        ctx.exitListeners.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      ctx.setReady(null);
      ctx.setChild(null);
      ctx.pool.pid = null;
    },
    onEvent(sessionId: string | WorkerListener, fn: WorkerListener) {
      if (typeof sessionId === "function") {
        ctx.globalListeners.add(sessionId);
        return () => ctx.globalListeners.delete(sessionId);
      }
      const slot = ctx.pool.slots.get(sessionId) ?? ctx.ensureSlot(sessionId);
      slot.listeners.add(fn);
      return () => slot.listeners.delete(fn);
    },
    onExit(fn: (exited: WorkerExit) => void) {
      ctx.exitListeners.add(fn);
      return () => ctx.exitListeners.delete(fn);
    },
    /** Worker-shaped facade for one slot so core can keep acquireWorker semantics. */
    sessionWorker(sessionId: string, key: unknown = null): WorkerHandle {
      ctx.ensureSlot(sessionId, key);
      return {
        mode: "acp",
        /** `native` when the harness advertises `_meta.steering`; `none` means ACP refuses a second prompt. */
        get steerMode() {
          return api.supportsSteering ? "native" : "none";
        },
        kind: ctx.kind,
        pid: ctx.pool.pid,
        poolId: ctx.id,
        acpSessionId: sessionId,
        session: key,
        exited: () => Boolean(ctx.getExited()),
        kill: (signal: string) => ctx.getChild()?.kill(signal as NodeJS.Signals),
        stderrTail: (limit?: number) => api.stderrTail(limit),
        command: async () => ({ sessionId }),
        onEvent: (listener: WorkerListener) => api.onEvent(sessionId, listener),
        onExit: (listener: (exited: WorkerExit) => void) => api.onExit(listener),
        state: async () => api.state({ sessionId }),
        prompt: async ({ text, images }: WorkerPromptInput) =>
          api.prompt({ sessionId, text, images }),
        steer: async ({ text, images }: WorkerPromptInput) =>
          api.steer({ sessionId, text, images }),
        abort: async () => {
          api.cancelSession(sessionId);
          // Wait for the cancelled turn to answer; a new prompt before that is refused.
          await api.waitSettled(sessionId, 10_000);
          return { ok: true };
        },
        waitSettled: (timeoutMs: number = 30_000) => api.waitSettled(sessionId, timeoutMs),
        hasOtherRunning: () => api.hasOtherRunning(sessionId),
        setWakeBusy: (busy: unknown) => api.setWakeBusy(sessionId, busy),
        close: async () => {
          await api.closeSession(sessionId);
        },
      };
    },
  };
  return api;
}
