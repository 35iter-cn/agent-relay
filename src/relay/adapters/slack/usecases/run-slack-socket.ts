import { ConfigError } from "../../../../infra/config/types.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { log } from "../../../../shared/log.ts";
import type { SlackWorkspace } from "../workspace.ts";
import type { SlackSocketHub } from "../socket-hub.ts";
import type { AcceptSlackEvent, SlackEventHandlers } from "./accept-slack-event.ts";
import type { PruneSlackUploads } from "./prune-slack-uploads.ts";

export class RunSlackSocket {
  constructor(
    private readonly slackWorkspace: SlackWorkspace,
    private readonly slackSocketHub: SlackSocketHub,
    private readonly acceptSlackEvent: AcceptSlackEvent,
    private readonly pruneSlackUploads: PruneSlackUploads,
  ) {}

  private async resolveSlackBotIds(): Promise<void> {
    const ws = this.slackWorkspace;
    for (const id of ws.botIds) {
      const bot = ws.bots[id];
      if (!bot?.botToken || (bot.botId && bot.workspace)) continue;
      try {
        const api = ws.apiForBot(id);
        const body = api ? await api("auth.test", {}) : null;
        if (body?.ok && body.bot_id) {
          bot.botId = String(body.bot_id);
          bot.workspace = String(body.team ?? "");
          bot.teamId = String(body.team_id ?? "");
          bot.workspaceUrl = String(body.url ?? "");
          log("info", "bot-id", id, bot.botId);
        } else {
          log("warn", "bot-id", id, body?.error ?? "no-bot_id");
        }
      } catch (error) {
        log("warn", "bot-id", id, errorMessage(error));
      }
    }
  }

  async execute(handlers: SlackEventHandlers): Promise<void> {
    const ws = this.slackWorkspace;
    const config = ws.relayConfig;
    if (config.configProblem) {
      log("error", config.configProblem.split(":")[0], config.configFile, config.configProblem);
      throw new ConfigError(config.configProblem);
    }
    if (!ws.botIds.length || !ws.primary?.appToken || !ws.primary?.botToken || !ws.defaultChannel) {
      const missing = !ws.botIds.length
        ? "bots"
        : !ws.primary?.appToken
          ? "bots[0].appToken"
          : !ws.primary?.botToken
            ? "bots[0].botToken"
            : "groups[0].channel";
      log("error", "missing-config", config.configFile, missing);
      throw new ConfigError(`missing-config: ${config.configFile}: ${missing}`);
    }
    log(
      "info",
      "start",
      `channel=${ws.defaultChannel}`,
      `bots=${ws.botIds.join(",")}`,
      `state=${config.stateDb?.() ?? "-"}`,
    );
    await this.resolveSlackBotIds();
    this.pruneSlackUploads.execute();
    await this.slackSocketHub.run({
      botIds: ws.botIds,
      handle: (event, botId) => this.acceptSlackEvent.execute(event, botId, handlers),
      onReady: handlers.onReady,
    });
  }
}
