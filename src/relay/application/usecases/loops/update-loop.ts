import type { SlackWorkspace } from "../../ports/slack.ts";
import {
  loopBotId,
  validateBotId,
  validateLoopTitle,
  validateSchedule,
} from "../../../domain/loops/model.ts";
import type { LoopRepository } from "../../ports/loops.ts";
import { now } from "../../../../shared/clock.ts";

export class UpdateLoop {
  constructor(
    private readonly loopStore: LoopRepository,
    private readonly slackWorkspace: SlackWorkspace,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  execute(input: { id: string; cron?: string; title?: string | null; botId?: string }): {
    refused?: string;
    id?: string;
  } {
    const loop = this.loopStore.get(input.id);
    if (!loop) return { refused: "not-found" };
    if (input.cron !== undefined) {
      const refused = validateSchedule({ cron: input.cron, nowMs: now() });
      if (refused) return { refused };
      loop.cron = String(input.cron ?? "");
      loop.lastSkipAt = null;
    }
    if (input.title !== undefined) {
      const refused = validateLoopTitle(input.title);
      if (refused) return { refused };
      loop.title = String(input.title ?? "").trim() || null;
    }
    if (input.botId !== undefined) {
      const botId = String(input.botId ?? "").trim();
      const bots = this.slackWorkspace.bots;
      const botExists = !bots || !Object.keys(bots).length ? true : Boolean(bots[botId]);
      const refused = validateBotId(botId) ?? (!botExists ? "unknown-bot" : null);
      if (refused) return { refused };
      if (loopBotId(loop) !== botId) {
        const from = loopBotId(loop);
        loop.botId = botId;
        loop.failStreak = 0;
        this.appendLog({ event: "loop-bot", loop: loop.id, from, to: botId });
      }
    }
    this.loopStore.save(loop);
    return { id: loop.id };
  }
}
