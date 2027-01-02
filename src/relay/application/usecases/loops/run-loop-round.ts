import type { Turn } from "../../../domain/turns/model.ts";
import type { TurnCatalog } from "../turns/catalog.ts";
import type { TurnEvents } from "../turns/events.ts";
import type { LoopPromptFiles } from "../../ports/prompts.ts";
import {
  Loop,
  loopBotId,
  loopLateMs,
  roundKeyFor,
  roundTitle,
  type LoopRecord,
} from "../../../domain/loops/model.ts";
import type { LoopRepository } from "../../ports/loops.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class RunLoopRound {
  constructor(
    private readonly loopStore: LoopRepository,
    private readonly turnCatalog: TurnCatalog,
    private readonly promptFiles: LoopPromptFiles,
    private readonly configDir: string,
    private readonly turnEvents: TurnEvents,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  private lastLine(loop: LoopRecord): string {
    if (loop.lastRunAt == null) return "This is the first round.";
    return `${new Date(loop.lastRunAt).toISOString()} ${loop.lastOutcome ?? "-"} (${loop.lastRunId ?? "-"})`;
  }

  execute(loop: LoopRecord, { trigger = "tick" }: { trigger?: string } = {}): Turn | null {
    const now = clockNow();
    let round = Number(loop.lastRound ?? 0) + 1;
    while (this.loopStore.roundByLoopRound(loop.id, round)) round += 1;
    const runId = roundKeyFor(loop.id, round);
    const header = roundTitle(loop, round);
    const lateMs = loopLateMs(loop, now);
    const promptFile = this.promptFiles.canonicalPromptPath(this.configDir, loop.id);
    const source = this.promptFiles.resolveLoopPrompt(promptFile);
    const ownerBot = loopBotId(loop);
    const record = this.loopStore.insertRound({
      loopId: loop.id,
      round,
      turnId: null,
      status: "running",
      outcome: null,
      trigger,
      lateMs,
      error: null,
      channel: null,
      threadTs: null,
      messageId: null,
      rootMessageId: null,
      lastLine: this.lastLine(loop),
      startedAt: now,
      finishedAt: null,
    });
    const turn = this.turnCatalog.create({
      origin: "loop",
      loopId: loop.id,
      loopRoundId: record.id,
      promptText: source.text ?? header,
      promptFile,
      promptName: runId,
      name: runId,
      dedupeId: runId,
      botId: ownerBot,
      rootText: header,
      authorId: "self",
      authorType: "bot",
      authorUsername: ownerBot,
      status: "queued",
      chain: 0,
    });
    record.turnId = turn.id;
    this.loopStore.saveRound(record);
    new Loop(loop).recordRound(round, runId, now);
    this.loopStore.save(loop);
    this.appendLog({
      event: "loop-round",
      loop: loop.id,
      runId,
      turn: turn.id,
      trigger,
      lateMs,
    });
    if (source.error) {
      turn.markFailed({
        at: clockNow(),
        errorCode: source.error,
        errorText: source.error,
      });
      this.turnCatalog.save(turn);
      void this.turnEvents.emit("round-outcome", {
        turn,
        result: {
          delivered: false,
          noop: false,
          messageId: null,
          channel: null,
        },
      });
      return turn;
    }
    this.turnEvents.requestDrain();
    return turn;
  }
}
