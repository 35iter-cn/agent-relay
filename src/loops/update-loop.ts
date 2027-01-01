import type { ChatPlatform } from "../shared/messaging.ts";
import { loopBotId, validateBotId, validateLoopTitle, validateSchedule } from "./model.ts";
import type { LoopStore } from "./store.ts";

export class UpdateLoop {
  constructor(
    private readonly loopStore: LoopStore,
    private readonly platform: ChatPlatform,
    private readonly now: () => number,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  execute(input: { id: string; cron?: string; title?: string | null; botId?: string }): {
    refused?: string;
    id?: string;
  } {
    const loop = this.loopStore.get(input.id);
    if (!loop) return { refused: "not-found" };
    if (input.cron !== undefined) {
      const refused = validateSchedule({ cron: input.cron, nowMs: this.now() });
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
      const bots = this.platform.bots;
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
