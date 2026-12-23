import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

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

export const SERVER_STARTUP_MS = 30_000;
const STDERR_CAP = 8 * 1024;
const SSE_BACKOFF_START_MS = 1_000;
const SSE_BACKOFF_MAX_MS = 30_000;
const ABORT_SETTLE_MS = 10_000;
const ACTIVITY_THROTTLE_MS = 2_000;
const SEEN_CAP = 4_000;
const STOP_GRACE_MS = 5_000;

/**
 * The server takes `files: [{ uri }]`, not base64 image blocks. The relay lands
 * attachments on the same host, so a `file://` path is the carrier; an image without
 * a path falls back to its `data:` URI. Nothing is dropped.
 */
function filesOf(images) {
  return (images ?? []).map((image) => ({
    uri: image.path ? pathToFileURL(image.path).href : `data:${image.mimeType};base64,${image.data}`,
  }));
}

/** Events that mean "the turn is alive", never answer text. */
const ACTIVITY_TYPES = new Set([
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

const STEP_FINISH_REASONS = new Map([
  ["tool-calls", "toolUse"],
  ["stop", "stop"],
  ["length", "length"],
]);

function stepStopReason(finish) {
  const value = String(finish ?? "");
  return STEP_FINISH_REASONS.get(value) ?? value;
}

/** `bin + cwd + bot` → one server. A daemon may run several bots on one binary. */
const managers = new Map();

function managerKey({ bin, cwd, env = {} }) {
  return [bin, cwd ?? "", env.AGENT_RELAY_BOT ?? ""].join("\u0000");
}

export function getOpencodeServerManager(opts = {}) {
  const key = managerKey(opts);
  let manager = managers.get(key);
  if (!manager) {
    manager = createOpencodeServerManager(opts);
    managers.set(key, manager);
  }
  return manager;
}

/** Test/daemon-shutdown hook: stop every server this process started. */
export async function resetOpencodeServerManagers() {
  const live = [...managers.values()];
  managers.clear();
  await Promise.all(live.map((manager) => manager.close().catch(() => {})));
}

export function createOpencodeServerManager({
  bin = "opencode",
  cwd,
  env = {},
  log = () => {},
  deps = {},
  idleMs = 3 * 60 * 60 * 1000,
  startupMs = SERVER_STARTUP_MS,
  now = () => Date.now(),
} = {}) {
  const spawn = deps.spawn ?? spawnProcess;
  const fetchImpl = deps.fetch ?? ((...args) => fetch(...args));
  const id = `opencode-server-${randomUUID().slice(0, 8)}`;
  /** Turn env is per-key; the server process is per-bot, so per-turn identity must not leak in. */
  const serverEnv = { ...process.env, ...env };
  for (const name of ["AGENT_RELAY_KEY", "AGENT_RELAY_CONVERSATION_ID", "AGENT_RELAY_LOOP_ROUND_ID", "AGENT_RELAY_SELF_CHAIN", "AGENT_RELAY_CHANNEL", "AGENT_RELAY_THREAD"]) delete serverEnv[name];

  /** Sessions relay created or resumed. Child and TUI sessions are never in here. */
  const ownedSessions = new Set();
  /** sessionId → runtime state; listeners belong to the current facade. */
  const sessions = new Map();
  /** `${sessionId}\0${assistantMessageID}` already emitted at least once. */
  const seenMessages = new Set();

  let proc = null;
  let url = null;
  let auth = null;
  let exited = null;
  let ready = null;
  let stopPromise = null;
  let stderr = "";
  let generation = 0;
  let idleTimer = null;
  let sse = null;
  let sseTimer = null;
  let sseDelay = SSE_BACKOFF_START_MS;

  const api = {
    id,
    kind: "opencode",
    get pid() {
      return proc?.pid ?? null;
    },
    get url() {
      return url;
    },
    exited: () => exited,
    busy,
    stderrTail: (limit = 1024) => stderr.slice(-limit),
    newSessionId,
    open,
    sessionWorker,
    close: () => stopServer("closed"),
  };

  function newSessionId() {
    return `ses_${randomUUID().replaceAll("-", "")}`;
  }

  function sessionState(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        key: null,
        openedGeneration: -1,
        promptBusy: false,
        wake: false,
        executing: false,
        aborting: false,
        turn: null,
        listeners: new Set(),
        exitListeners: new Set(),
        waiters: new Set(),
        toolNames: new Map(),
        lastActivityEmittedAt: 0,
      };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function busy() {
    for (const state of sessions.values()) {
      if (state.promptBusy || state.executing || state.wake) return true;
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
      void stopServer("idle").catch((error) => log("warn", "opencode-server-idle", String(error?.message ?? error)));
    }, idleMs);
    idleTimer.unref?.();
  }

  function clearIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  }

  function touch(state, { activity = false } = {}) {
    armIdle();
    // Text deltas arrive in bursts; one progress frame per couple of seconds is enough.
    if (!activity) return;
    const at = now();
    if (at - state.lastActivityEmittedAt < ACTIVITY_THROTTLE_MS) return;
    state.lastActivityEmittedAt = at;
    emitFor(state, { type: "session_activity" });
  }

  function emitFor(state, record) {
    for (const listener of [...state.listeners]) {
      try {
        listener(record);
      } catch (error) {
        log("warn", "opencode-server-listener", String(error?.message ?? error));
      }
    }
  }

  function remember(state, messageId) {
    if (!messageId) return true;
    const key = `${state.sessionId}\u0000${messageId}`;
    if (seenMessages.has(key)) return false;
    seenMessages.add(key);
    if (seenMessages.size > SEEN_CAP) seenMessages.delete(seenMessages.values().next().value);
    return true;
  }

  function settleWaiters(state) {
    for (const done of [...state.waiters]) done();
    state.waiters.clear();
  }

  function beginTurn(state, emitStart) {
    if (state.turn?.settled) state.turn = null;
    if (!state.turn) state.turn = { started: false, settled: false, replayed: false, texts: new Map(), messageId: null, seq: 0 };
    state.executing = true;
    touch(state);
    if (!state.turn.started) {
      state.turn.started = true;
      if (emitStart) emitFor(state, { type: "turn_start" });
    }
  }

  /**
   * One message_end per assistant message: the step's non-empty `session.text.ended`
   * blocks joined in arrival order, emitted when `session.step.ended` closes the step, or
   * at execution end for whatever is still held. Blocks accumulate under their own identity
   * (assistantMessageID + ordinal — the block key in OpenCode's event schema), so a
   * replayed block updates in place instead of joining a second copy. The last block's
   * assistantMessageID remains the delivery dedupe key: a replay never emits a second frame.
   */
  function flushMessages(state, turn, reason) {
    const text = [...turn.texts.values()].join("\n\n");
    turn.texts.clear();
    if (!text) return true;
    if (!remember(state, turn.messageId)) return false;
    emitFor(state, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text }], stopReason: reason },
    });
    return true;
  }

  function finishTurn(state, reason) {
    const turn = state.turn;
    state.turn = null;
    state.executing = false;
    state.promptBusy = false;
    state.aborting = false;
    if (!turn || turn.settled) {
      settleWaiters(state);
      armIdle();
      return;
    }
    turn.settled = true;
    if (turn.replayed || !flushMessages(state, turn, reason)) {
      // A replay of an already-emitted message must not settle a newer turn either.
      settleWaiters(state);
      armIdle();
      return;
    }
    emitFor(state, { type: "agent_settled", stopReason: reason, ...(reason === "aborted" ? { aborted: true } : {}) });
    settleWaiters(state);
    armIdle();
  }

  function handleEvent(event) {
    const type = String(event?.type ?? "");
    const data = event?.data;
    if (!data || typeof data !== "object") return;
    const sessionId = data.sessionID ?? data.session?.id ?? null;
    if (!sessionId || !ownedSessions.has(sessionId)) return;
    const state = sessions.get(sessionId);
    if (!state) return;

    if (type === "session.execution.started") {
      state.turn = null;
      state.toolNames.clear();
      beginTurn(state, true);
      return;
    }
    if (type === "session.text.ended") {
      beginTurn(state, false);
      const text = typeof data.text === "string" ? data.text : "";
      if (text.trim()) {
        const messageId = data.assistantMessageID ? String(data.assistantMessageID) : null;
        const key = messageId ? `${messageId}\u0000${data.ordinal ?? ""}` : `anon\u0000${(state.turn.seq += 1)}`;
        state.turn.texts.set(key, text);
        if (messageId) state.turn.messageId = messageId;
      }
      touch(state, { activity: true });
      return;
    }
    if (type === "session.step.ended") {
      const turn = state.turn;
      if (turn && !turn.settled && !flushMessages(state, turn, stepStopReason(data.finish))) turn.replayed = true;
      touch(state, { activity: true });
      return;
    }
    if (type === "session.execution.succeeded") {
      finishTurn(state, "stop");
      return;
    }
    if (type === "session.execution.failed") {
      finishTurn(state, "error");
      return;
    }
    if (type === "session.execution.interrupted") {
      finishTurn(state, "aborted");
      return;
    }
    if (type === "session.idle") {
      // An interrupt without an explicit interrupted frame must not deliver half a turn.
      finishTurn(state, state.aborting ? "aborted" : "stop");
      return;
    }
    if (type === "session.tool.input.started") {
      // The call's name lives here; `session.tool.called` carries the input but not the name.
      if (data.id) state.toolNames.set(String(data.id), data.name ?? null);
      touch(state, { activity: true });
      return;
    }
    if (type === "session.tool.called") {
      touch(state, { activity: true });
      const toolCallId = data.id ?? null;
      emitFor(state, {
        type: "tool_execution_start",
        toolName: data.name ?? (toolCallId ? state.toolNames.get(String(toolCallId)) : null) ?? null,
        toolCallId,
        args: data.input,
      });
      return;
    }
    if (type === "session.tool.success" || type === "session.tool.failed") {
      touch(state, { activity: true });
      const toolCallId = data.id ?? null;
      emitFor(state, {
        type: "tool_execution_end",
        toolName: data.name ?? (toolCallId ? state.toolNames.get(String(toolCallId)) : null) ?? null,
        toolCallId,
        isError: type === "session.tool.failed",
      });
      if (toolCallId) state.toolNames.delete(String(toolCallId));
      return;
    }
    if (ACTIVITY_TYPES.has(type)) touch(state, { activity: true });
  }

  function handleSseBlock(block) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) return; // comment, id or event-only frame
    let event;
    try {
      event = JSON.parse(data);
    } catch (error) {
      log("warn", "opencode-server-frame", String(error?.message ?? error));
      return;
    }
    handleEvent(event);
  }

  async function pumpSse(response, controller) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? "";
      for (const block of blocks) handleSseBlock(block);
    }
  }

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
    void pumpSse(response, controller)
      .then(() => {
        // The server closed a healthy stream (not an abort): resubscribe.
        if (!controller.signal.aborted) scheduleReconnect();
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        log("warn", "opencode-server-sse", String(error?.message ?? error));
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
        log("warn", "opencode-server-reconnect", String(error?.message ?? error));
        scheduleReconnect();
      });
    }, delay);
    sseTimer.unref?.();
  }

  async function request(method, path, body, { timeoutMs = 30_000 } = {}) {
    if (!url || !auth) throw new Error("opencode-server-not-ready");
    const controller = new AbortController();
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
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
        throw new Error(`opencode-server-${response.status}${hint} ${method} ${path} ${text.slice(0, 200)}`.trim());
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

  function markExited(record) {
    if (exited) return;
    exited = record;
    clearIdle();
    for (const state of sessions.values()) {
      state.promptBusy = false;
      state.executing = false;
      state.turn = null;
      settleWaiters(state);
      for (const listener of [...state.exitListeners]) {
        try {
          listener(exited);
        } catch (error) {
          log("warn", "opencode-server-exit-listener", String(error?.message ?? error));
        }
      }
    }
    // The server is gone; ownership is re-established when the next message resumes a session.
    sessions.clear();
    ownedSessions.clear();
  }

  function attachProcess(child) {
    proc = child;
    generation += 1;
    exited = null;
    stderr = "";
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_CAP);
    });
    child.on("error", (error) => log("warn", "opencode-server-spawn", String(error?.message ?? error)));
    child.on("exit", (code, signal) => {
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

  function readStartup(child, timeoutMs) {
    return new Promise((resolve, reject) => {
      let buffer = "";
      let listening = null;
      let password = null;
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve({ url: listening, password });
      };
      const timer = setTimeout(() => finish(new Error(`opencode-server-startup timeout ${timeoutMs}ms`)), timeoutMs);
      child.on("exit", (code, signal) => finish(new Error(`opencode-server-exit ${code ?? signal ?? ""}`.trim())));
      child.stdout?.setEncoding?.("utf8");
      child.stdout?.on("data", (chunk) => {
        buffer += chunk;
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf("\n");
          if (!line) continue;
          if (line.startsWith("server listening on ")) listening = line.slice("server listening on ".length).trim();
          else if (line.startsWith("server password ")) password = line.slice("server password ".length).trim();
          if (listening && password) finish();
        }
      });
    });
  }

  async function start() {
    const child = spawn(bin, ["serve", "--hostname=127.0.0.1", "--port=0"], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: serverEnv,
    });
    attachProcess(child);
    let startup;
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
    return url;
  }

  function ensureReady() {
    if (ready) return ready;
    if (stopPromise) return stopPromise.then(() => ensureReady());
    const current = start();
    ready = current;
    current.catch(() => {
      if (ready === current) ready = null;
    });
    return current;
  }

  function stopServer(reason = "closed") {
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
        const done = new Promise((resolve) => {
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

  async function open({ sessionId = null, resumeSessionId = null, key = null, title = null } = {}) {
    await ensureReady();
    // No id from the DB: let OpenCode mint one (POST without id), then persist what it returns.
    if (!sessionId) {
      const created = await request("POST", "/api/session", {
        ...(title ? { title } : {}),
      });
      const id = created?.data?.id ?? null;
      if (!id) throw new Error("opencode-server create returned no session id");
      const state = sessionState(id);
      if (key) state.key = key;
      state.openedGeneration = generation;
      ownedSessions.add(id);
      log("info", "opencode-session", `key=${key ?? "-"} session=${id} resumed=false`);
      return { sessionId: id, managerId: id };
    }
    const state = sessionState(sessionId);
    if (key) state.key = key;
    if (state.openedGeneration !== generation) {
      const created = await request("POST", "/api/session", {
        id: sessionId,
        ...(title ? { title } : {}),
      });
      const createdId = created?.data?.id ?? sessionId;
      if (createdId !== sessionId) throw new Error(`opencode-server session id mismatch ${createdId}`);
      state.openedGeneration = generation;
      ownedSessions.add(sessionId);
      log("info", "opencode-session", `key=${key ?? "-"} session=${sessionId} resumed=${Boolean(resumeSessionId)}`);
    }
    return { sessionId, managerId: id };
  }

  function sessionWorker(sessionId = null, key = null, { resumeSessionId = null, title = null } = {}) {
    /** Resolved after open(); null means "ask the server for a new id". */
    let resolvedId = sessionId;
    if (resolvedId) {
      const held = sessionState(resolvedId);
      if (key) held.key = key;
    }
    /** Server generation this facade was opened against; a restart makes an old facade exited. */
    let openedGeneration = -1;
    let opening = null;
    const earlyListeners = new Set();
    const earlyExitListeners = new Set();
    const readyFor = () => {
      if (!opening) {
        opening = open({ sessionId: resolvedId, resumeSessionId, key, title: title ?? key }).then((result) => {
          resolvedId = result.sessionId;
          const state = sessionState(resolvedId);
          if (key) state.key = key;
          for (const listener of earlyListeners) state.listeners.add(listener);
          for (const listener of earlyExitListeners) state.exitListeners.add(listener);
          earlyListeners.clear();
          earlyExitListeners.clear();
          openedGeneration = generation;
          return result;
        });
      }
      return opening;
    };
    const live = () => {
      if (!resolvedId) throw new Error("opencode session not opened");
      return sessionState(resolvedId);
    };

    return {
      mode: "http",
      kind: "opencode",
      /** The server accepts a mid-turn prompt with `delivery: "steer"`. */
      steerMode: "native",
      get pid() {
        return proc?.pid ?? null;
      },
      /** Shared-process marker: core must interrupt this session, not SIGTERM the server. */
      poolId: id,
      get acpSessionId() {
        return resolvedId;
      },
      session: key,
      exited: () => Boolean(exited) || (openedGeneration >= 0 && openedGeneration !== generation),
      kill: (signal) => {
        try {
          proc?.kill(signal);
        } catch {}
      },
      stderrTail: (limit = 1024) => api.stderrTail(limit),
      command: async () => {
        await readyFor();
        return { sessionId: resolvedId };
      },
      onEvent: (listener) => {
        if (resolvedId && openedGeneration >= 0) {
          const state = live();
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        }
        earlyListeners.add(listener);
        return () => earlyListeners.delete(listener);
      },
      onExit: (listener) => {
        if (resolvedId && openedGeneration >= 0) {
          const state = live();
          state.exitListeners.add(listener);
          return () => state.exitListeners.delete(listener);
        }
        earlyExitListeners.add(listener);
        return () => earlyExitListeners.delete(listener);
      },
      state: async () => {
        await readyFor();
        const state = live();
        return {
          sessionId: resolvedId,
          isStreaming: Boolean(state.promptBusy || state.executing),
          messageCount: 0,
          pendingMessageCount: 0,
        };
      },
      prompt: async ({ text, images }) => {
        await readyFor();
        const state = live();
        state.promptBusy = true;
        state.aborting = false;
        state.turn = null;
        touch(state);
        emitFor(state, { type: "turn_waiting" });
        const body = { text: String(text ?? "") };
        const files = filesOf(images);
        if (files.length) body.files = files;
        try {
          await request("POST", `/api/session/${resolvedId}/prompt`, body);
        } catch (error) {
          state.promptBusy = false;
          state.executing = false;
          throw error;
        }
        return "started";
      },
      steer: async ({ text, images }) => {
        await readyFor();
        const state = live();
        const body = { text: String(text ?? "") };
        const files = filesOf(images);
        if (files.length) body.files = files;
        if (!state.promptBusy && !state.executing) {
          await request("POST", `/api/session/${resolvedId}/prompt`, body);
          return "started";
        }
        try {
          await request("POST", `/api/session/${resolvedId}/prompt`, { ...body, delivery: "steer" });
          return "steered";
        } catch (error) {
          log("warn", "opencode-steer", String(error?.message ?? error));
          return null;
        }
      },
      abort: async () => {
        try {
          await readyFor();
        } catch {
          return { ok: true };
        }
        const state = live();
        state.aborting = true;
        try {
          await request("POST", `/api/session/${resolvedId}/interrupt`, undefined, { timeoutMs: 15_000 });
        } catch (error) {
          log("warn", "opencode-abort", String(error?.message ?? error));
        }
        const settled = await waitSettled(ABORT_SETTLE_MS);
        if (!settled) finishTurn(state, "aborted");
        return { ok: true };
      },
      waitSettled,
      hasOtherRunning: () => {
        const state = resolvedId ? sessions.get(resolvedId) : null;
        return [...sessions.values()].some((other) => other !== state && (other.promptBusy || other.executing || other.wake));
      },
      setWakeBusy: (busyValue) => {
        if (!resolvedId) return;
        const state = live();
        state.wake = Boolean(busyValue);
        if (state.wake) touch(state);
        else armIdle();
      },
      close: async () => {
        if (!resolvedId) {
          earlyListeners.clear();
          earlyExitListeners.clear();
          armIdle();
          return;
        }
        const state = live();
        state.listeners.clear();
        state.exitListeners.clear();
        state.wake = false;
        // Nothing is running (core closes idle workers): drop the runtime slot. The next
        // message reopens the same session id, and the server still owns its history.
        if (!state.promptBusy && !state.executing) {
          sessions.delete(resolvedId);
          ownedSessions.delete(resolvedId);
        }
        armIdle();
      },
    };

    function waitSettled(timeoutMs = 30_000) {
      const current = resolvedId ? sessions.get(resolvedId) : null;
      if (!current || (!current.promptBusy && !current.executing)) return Promise.resolve(true);
      return new Promise((resolve) => {
        let done = false;
        const finish = (value) => {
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

  return api;
}

/**
 * Worker factory entry used by core for the `opencode` kind.
 * Returns a facade over one session; `state()`/`prompt()` start the shared server lazily.
 */
export function createOpencodeServerWorker({
  bin = "opencode",
  session,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  resumeSessionId = null,
  idleMs,
} = {}) {
  const manager = getOpencodeServerManager({ bin, cwd, env, log, deps, idleMs });
  // DB id → resume; no id → open() POSTs without id and takes whatever OpenCode returns.
  return manager.sessionWorker(resumeSessionId, session, { resumeSessionId, title: session });
}
