import type { SlackWorkspace } from "../../ports/slack.ts";
import type { LoopPromptFiles } from "../../ports/prompts.ts";
import {
  activeLoopCount,
  createLoop as createLoopRecord,
  isLoopId,
  validateBotId,
  validateLoopTitle,
  validateSchedule,
} from "../../../domain/loops/model.ts";
import type { LoopRepository } from "../../ports/loops.ts";
import { now } from "../../../../shared/clock.ts";

export class CreateLoop {
  constructor(
    private readonly loopStore: LoopRepository,
    private readonly promptFiles: LoopPromptFiles,
    private readonly configDir: string,
    private readonly slackWorkspace: SlackWorkspace,
  ) {}

  execute(input: {
    id?: string;
    title?: string | null;
    cron?: string;
    botId?: string | null;
    createdBy?: string | null;
  }): { refused?: string; id?: string } {
    const id = String(input.id ?? "");
    if (!isLoopId(id)) return { refused: "bad-loop-id" };
    const refused =
      validateSchedule({ cron: input.cron, nowMs: now() }) ??
      validateLoopTitle(input.title) ??
      this.promptFiles.validateLoopPrompt({ id, configDir: this.configDir }) ??
      validateBotId(input.botId ?? "");
    if (refused) return { refused };
    const bots = this.slackWorkspace.bots;
    const botExists =
      !bots || !Object.keys(bots).length ? true : Boolean(bots[String(input.botId)]);
    if (!botExists) return { refused: "unknown-bot" };
    const loops = this.loopStore.list();
    if (loops.some((loop) => loop.id === id)) return { refused: "duplicate", id };
    if (activeLoopCount(loops) >= 20) return { refused: "too-many-loops" };
    const loop = createLoopRecord({
      id,
      title: input.title,
      cron: input.cron,
      botId: String(input.botId),
      promptFile: this.promptFiles.canonicalPromptPath(this.configDir, id),
      createdBy: input.createdBy ?? null,
      now: now(),
    });
    this.loopStore.insert(loop);
    return { id };
  }
}
