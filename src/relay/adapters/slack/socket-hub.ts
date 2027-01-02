import { log } from "../../../shared/log.ts";
import type { SlackEvent } from "./types.ts";
import type { SlackStateStore } from "../persistence/sqlite/slack-state-store.ts";
import type { SlackWorkspace } from "./workspace.ts";
import type { createSocketClient } from "./socket.ts";

type SocketClient = ReturnType<typeof createSocketClient>;

export class SlackSocketHub {
  constructor(
    private readonly slackWorkspace: SlackWorkspace,
    private readonly slackStateStore: SlackStateStore,
    private readonly slackSocketClient: SocketClient,
  ) {}

  async run({
    botIds,
    handle,
    onReady,
  }: {
    botIds: string[];
    handle: (event: SlackEvent | undefined, botId: string) => Promise<void>;
    onReady?: () => void;
  }): Promise<void> {
    const { openSocket, connect } = this.slackSocketClient;
    let readyAnnounced = false;
    const announceReady = (): void => {
      if (readyAnnounced) return;
      readyAnnounced = true;
      onReady?.();
    };
    const runBotSocket = async (botId: string): Promise<void> => {
      const bot = this.slackWorkspace.bots[botId];
      let backoff = 1_000;
      let conn: Awaited<ReturnType<typeof connect>> | null = null;
      let authAlerts = 0;
      for (;;) {
        if (!conn) {
          try {
            conn = await connect(await openSocket(bot.appToken), (event) => {
              handle(event, botId).catch((error) => log("error", "handle", botId, String(error)));
            });
            log("info", "socket-hello", botId);
            announceReady();
          } catch (error) {
            log("error", "connect", botId, String(error));
            const authFailure =
              String(error).includes("invalid_auth") || String(error).includes("not_authed");
            authAlerts = authFailure ? authAlerts + 1 : 0;
            if (authFailure && authAlerts >= 3)
              this.slackStateStore.alertOnce(
                "auth",
                `relay: bot ${botId} cannot receive Slack events; app token authentication failed (${error})`,
              );
            await new Promise((resolve) => setTimeout(resolve, backoff));
            backoff = Math.min(backoff * 2, 60_000);
            continue;
          }
          backoff = 1_000;
          authAlerts = 0;
        }

        const why = await conn.waitClosed;
        log("warn", "connection-lost", botId, why);
        if (why.startsWith("stale:"))
          this.slackStateStore.alertOnce(
            "stale",
            `relay: bot ${botId}'s connection to Slack dropped (${why.slice(6)}); reconnecting automatically`,
          );

        if (why === "refresh") {
          try {
            const next = await connect(await openSocket(bot.appToken), (event) => {
              handle(event, botId).catch((error) => log("error", "handle", botId, String(error)));
            });
            const old = conn;
            conn = next;
            old.shutdown("rotated");
            log("info", "rotated", botId, "refresh");
          } catch (error) {
            log("error", "rotate", botId, String(error));
            conn.shutdown("rotate-failed");
            conn = null;
            await new Promise((resolve) => setTimeout(resolve, 1_000));
          }
          continue;
        }

        conn = null;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    };
    await Promise.all(botIds.map((id) => runBotSocket(id)));
  }
}
