import type { Turn, TurnLoopInfo } from "../../../domain/turns/model.ts";
import {
  loopBotId,
  roundTitle,
  type LoopRecord,
  type RoundRecord,
} from "../../../domain/loops/model.ts";
import type { LoopPromptFiles } from "../../ports/prompts.ts";
import type { LoopRepository } from "../../ports/loops.ts";

export class LoopRoundCatalog {
  constructor(
    private readonly loopStore: LoopRepository,
    private readonly promptFiles: LoopPromptFiles,
    private readonly configDir: string,
  ) {}

  list(): LoopRecord[] {
    return this.loopStore.list();
  }

  get(id: string): LoopRecord | null {
    return this.loopStore.get(id);
  }

  round(id: number): RoundRecord | null {
    return this.loopStore.roundById(id);
  }

  rounds(loopId: string, limit?: number): RoundRecord[] {
    return this.loopStore.rounds(loopId, limit);
  }

  allRounds(): RoundRecord[] {
    return this.loopStore.listRounds();
  }

  roundByTurn(turnId: string): RoundRecord | null {
    return this.loopStore.roundByTurn(turnId);
  }

  turnInfo(turn: Turn): TurnLoopInfo | null {
    const state = turn.state;
    if (!state.loopId) return null;
    const loop = this.loopStore.get(state.loopId);
    const round = state.loopRoundId != null ? this.loopStore.roundById(state.loopRoundId) : null;
    if (!loop || !round) return null;
    const promptFile = this.promptFiles.canonicalPromptPath(this.configDir, loop.id);
    const source = this.promptFiles.resolveLoopPrompt(promptFile);
    return {
      id: loop.id,
      title: loop.title,
      round: round.round,
      prompt: source.text ?? state.promptText,
      promptFile,
      last: round.lastLine ?? "",
      trigger: round.trigger ?? "resume",
      lateMs: round.lateMs ?? 0,
      botId: loop.botId ?? "pi",
    };
  }

  roundTarget(id: number): {
    id: number;
    loopId: string;
    round: number;
    title: string;
    botId: string;
    status: string;
    channel: string | null;
    threadTs: string | null;
    messageId: string | null;
    rootMessageId: string | null;
  } | null {
    const round = this.loopStore.roundById(id);
    if (!round) return null;
    const loop = this.loopStore.get(round.loopId);
    return {
      id: round.id,
      loopId: round.loopId,
      round: round.round,
      title: loop ? roundTitle(loop, round.round) : `${round.loopId} · round ${round.round}`,
      botId: loop ? loopBotId(loop) : "pi",
      status: round.status,
      channel: round.channel,
      threadTs: round.threadTs,
      messageId: round.messageId,
      rootMessageId: round.rootMessageId,
    };
  }
}
