import { log } from "../../application/shared/log.ts";
import type { SlackApiResult, SlackEnvelope, SlackEvent, SlackFetch } from "./types.ts";

interface WebSocketLike {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  send(data: string): void;
  close(): void;
  terminate(): void;
  ping(): void;
}

export type SocketCtor = new (url: string) => WebSocketLike;

export interface SocketTimings {
  pingMs?: number;
  serverPingTimeoutMs?: number;
  pongTimeoutMs?: number;
  helloTimeoutMs?: number;
  closeTimeoutMs?: number;
}

export interface SocketClientDeps {
  Socket: SocketCtor;
  fetchFn: SlackFetch;
  alertOnce: (kind: string, text: string) => void;
  timings?: SocketTimings;
}

const PING_MS = 10_000;
const SERVER_PING_TIMEOUT_MS = 30_000;
/**
 * The pong timeout is checked on every ping tick before the next ping is sent, so
 * it has to cover a full ping interval plus scheduling jitter. Equal to PING_MS it
 * left only the RTT as margin and killed healthy sockets whenever the event loop
 * was busy; three ping intervals keep a live connection up.
 */
const PONG_TIMEOUT_MS = 3 * PING_MS;
const REFRESH_MS = 0;
const MIN_REFRESH_MS = 60_000;
const HELLO_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
const HEARTBEAT_LOG_EVERY = 3;

export function heartbeatVerdict(
  conn: { lastServerPingAt: number; lastPongAt: number | null },
  now: number,
  cfg: { serverPingTimeoutMs?: number; pongTimeoutMs?: number } = {},
): string | null {
  const serverPingTimeoutMs = cfg.serverPingTimeoutMs ?? SERVER_PING_TIMEOUT_MS;
  const pongTimeoutMs = cfg.pongTimeoutMs ?? PONG_TIMEOUT_MS;
  if (now - conn.lastServerPingAt > serverPingTimeoutMs) return "no-server-ping";
  if (conn.lastPongAt && now - conn.lastPongAt > pongTimeoutMs) return "no-pong";
  return null;
}

export function refreshDelayMs(lifetimeMs: number, overrideMs: number = 0): number {
  return overrideMs || Math.max(Math.round(lifetimeMs * 0.8), MIN_REFRESH_MS);
}

export type Conn = {
  hello: SlackEnvelope | null;
  why: string | null;
  closed: boolean;
  lastServerPingAt: number;
  lastPongAt: number | null;
  pingSentAt: number | null;
  lastRttMs: number | null;
  lifetimeMs: number;
  onHello: (() => void) | null;
  waitClosed: Promise<string>;
  settle: (why: string) => void;
  shutdown: (why: string) => void;
  beatTimer?: ReturnType<typeof setInterval>;
  refreshTimer?: ReturnType<typeof setTimeout>;
};

export function createSocketClient({ Socket, fetchFn, alertOnce, timings = {} }: SocketClientDeps) {
  const pingMs = timings.pingMs ?? PING_MS;
  const serverPingTimeoutMs = timings.serverPingTimeoutMs ?? SERVER_PING_TIMEOUT_MS;
  const pongTimeoutMs = timings.pongTimeoutMs ?? PONG_TIMEOUT_MS;
  const helloTimeoutMs = timings.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
  const closeTimeoutMs = timings.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  async function openSocket(appToken: string): Promise<string> {
    const res = await fetchFn("https://slack.com/api/apps.connections.open", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${appToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "",
    });
    const body = (await res.json()) as SlackApiResult;
    if (!body.ok) throw new Error(`connections.open ${body.error}`);
    return String(body.url ?? "");
  }

  function newConnection(url: string, onEvent: (event: SlackEvent | undefined) => void): Conn {
    const ws = new Socket(url);
    const conn: Conn = {
      hello: null,
      why: null,
      closed: false,
      lastServerPingAt: Date.now(),
      lastPongAt: null,
      pingSentAt: null,
      lastRttMs: null,
      lifetimeMs: 0,
      onHello: null,
      waitClosed: Promise.resolve(""),
      settle: () => {},
      shutdown: () => {},
    };
    conn.waitClosed = new Promise<string>(
      (resolve) =>
        (conn.settle = (why) => ((conn.why = conn.why ?? why), resolve(conn.why ?? why))),
    );

    /**
     * A socket that never fires `close` after close/terminate must not wedge the
     * reconnect loop: settle `waitClosed` on a timer as a last resort.
     */
    const settleAfterTimeout = (why: string): void => {
      setTimeout(() => {
        if (conn.closed) return;
        log("warn", "close-timeout", why);
        try {
          ws.terminate();
        } catch {}
        conn.settle(why);
      }, closeTimeoutMs).unref();
    };

    const stale = (reason: string): void => {
      if (conn.why) return;
      conn.why = `stale:${reason}`;
      log("warn", "ping-timeout", reason);
      clearInterval(conn.beatTimer);
      try {
        ws.terminate();
      } catch {
        try {
          ws.close();
        } catch {}
      }
      settleAfterTimeout(conn.why);
    };

    conn.shutdown = (why: string): void => {
      conn.why = conn.why ?? why;
      clearInterval(conn.beatTimer);
      clearTimeout(conn.refreshTimer);
      try {
        ws.close();
      } catch {}
      settleAfterTimeout(why);
    };

    let beats = 0;
    conn.beatTimer = setInterval(() => {
      const now = Date.now();
      const verdict = heartbeatVerdict(conn, now, { serverPingTimeoutMs, pongTimeoutMs });
      if (verdict) return stale(verdict);
      beats += 1;
      if (beats % HEARTBEAT_LOG_EVERY === 0)
        log(
          "heartbeat",
          `rtt=${conn.lastRttMs ?? "-"}ms`,
          `server-ping-age=${now - conn.lastServerPingAt}ms`,
        );
      try {
        conn.pingSentAt = now;
        ws.ping();
      } catch (error) {
        log("warn", "ping", String(error));
        stale("ping-failed");
      }
    }, pingMs);

    ws.addEventListener("open", () => (conn.lastServerPingAt = Date.now()));
    ws.addEventListener("ping", () => (conn.lastServerPingAt = Date.now()));
    ws.addEventListener("pong", () => {
      conn.lastPongAt = Date.now();
      if (conn.pingSentAt) conn.lastRttMs = conn.lastPongAt - conn.pingSentAt;
    });

    ws.addEventListener("message", (rawFrame: unknown) => {
      const frame = rawFrame as { data?: unknown };
      let envelope: SlackEnvelope;
      try {
        envelope = JSON.parse(String(frame.data ?? "")) as SlackEnvelope;
      } catch (error) {
        return log("warn", "frame", String(error));
      }
      if (envelope.envelope_id) ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      if (envelope.type === "hello") {
        conn.hello = envelope;
        conn.lastServerPingAt = Date.now();
        conn.lifetimeMs = Number(envelope.debug_info?.approximate_connection_time ?? 0) * 1_000;
        const refreshIn = refreshDelayMs(conn.lifetimeMs, REFRESH_MS);
        log(
          "info",
          "hello",
          `${envelope.num_connections ?? 1} conn`,
          `lifetime=${Math.round(conn.lifetimeMs / 1_000)}s`,
          `refresh=${Math.round(refreshIn / 1_000)}s`,
        );
        conn.refreshTimer = setTimeout(() => conn.shutdown("refresh"), refreshIn);
        conn.onHello?.();
        return;
      }
      if (envelope.type === "disconnect") {
        const reason = envelope.reason ?? "";
        conn.why = `disconnect:${reason}`;
        log("warn", "disconnect", reason);
        if (reason === "link_disabled")
          alertOnce(
            "link_disabled",
            "relay: the Slack side disabled Socket Mode (link_disabled); events are not coming through until someone re-enables it manually",
          );
        try {
          ws.close();
        } catch {}
        return;
      }
      if (envelope.type !== "events_api") return log("ignore", "envelope", envelope.type ?? "");
      onEvent(envelope.payload?.event);
    });

    ws.addEventListener("error", (rawEvent: unknown) => {
      const event = rawEvent as { message?: unknown } | null | undefined;
      log("warn", "ws-error", String(event?.message ?? event));
    });
    ws.addEventListener("close", () => {
      conn.closed = true;
      clearInterval(conn.beatTimer);
      clearTimeout(conn.refreshTimer);
      conn.settle(conn.why ?? "closed");
    });

    return conn;
  }

  function connect(url: string, onEvent: (event: SlackEvent | undefined) => void): Promise<Conn> {
    const conn = newConnection(url, onEvent);
    return new Promise<Conn>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.shutdown("hello-timeout");
        reject(new Error("hello timeout"));
      }, helloTimeoutMs);
      conn.onHello = () => {
        clearTimeout(timer);
        resolve(conn);
      };
      conn.waitClosed.then((why) => {
        clearTimeout(timer);
        reject(new Error(`closed before hello: ${why}`));
      });
    });
  }

  return { openSocket, connect };
}
