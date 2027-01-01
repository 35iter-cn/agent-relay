import { log } from "../shared/log.ts";
import { errorMessage } from "../shared/errors.ts";
import { messageText } from "../notices/replies.ts";
import type { NoticeService } from "../notices/service.ts";
import type { MetaStore } from "../infra/meta.ts";
import type { Turn, TurnLoopInfo, TurnRequest } from "../turns/model.ts";
import { LOOP_THROTTLE_MS } from "../shared/limits.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import {
  Loop,
  LOOP_ROUNDS_PER_HOUR,
  activeLoopCount,
  createLoop,
  isLoopId,
  loopBotId,
  loopLateMs,
  roundKeyFor,
  roundSkipReason,
  roundTitle,
  truncateOutput,
  validateBotId,
  validateLoopTitle,
  validateSchedule,
  type LoopRecord,
  type LoopState,
  type RoundRecord,
} from "./model.ts";
import { LoopStore } from "./store.ts";

export interface LoopPrompts {
  canonicalPromptPath(configDir: string, id: string): string;
  loopDir(configDir: string, id: string): string;
  resolveLoopPrompt(file: string): { text?: string; error?: string };
  validateLoopPrompt(input?: { id?: unknown; configDir?: unknown }): string | null;
}

export interface LoopTurns {
  create(request: TurnRequest): Turn;
  activeForLoop(loopId: string): Turn | null;
  activeForRound(roundId: number): Turn | null;
  latestForRound(roundId: number): Turn | null;
  save?(turn: Turn): void;
}

export interface LoopServiceDeps {
  store: LoopStore;
  turns: LoopTurns;
  prompts: LoopPrompts;
  notices: NoticeService;
  meta: MetaStore;
  configDir: string;
  now: () => number;
  requestDrain: () => void;
  appendLog: (record: Record<string, unknown>) => void;
  botExists?: (botId: string) => boolean;
  maxWorkers?: () => number;
  runningCount?: () => number;
  throttleMs?: number;
}

export interface RoundDeliveryResult {
  delivered: boolean;
  noop: boolean;
  messageId: string | null;
  channel: string | null;
}

export class LoopService {
  constructor(private readonly deps: LoopServiceDeps) {}

  list(): LoopRecord[] {
    return this.deps.store.list();
  }

  get(id: string): LoopRecord | null {
    return this.deps.store.get(id);
  }

  round(id: number): RoundRecord | null {
    return this.deps.store.roundById(id);
  }

  rounds(loopId: string, limit?: number): RoundRecord[] {
    return this.deps.store.rounds(loopId, limit);
  }

  allRounds(): RoundRecord[] {
    return this.deps.store.listRounds();
  }

  roundByTurn(turnId: string): RoundRecord | null {
    return this.deps.store.roundByTurn(turnId);
  }

  turnInfo(turn: Turn): TurnLoopInfo | null {
    const state = turn.state;
    if (!state.loopId) return null;
    const loop = this.deps.store.get(state.loopId);
    const round = state.loopRoundId != null ? this.deps.store.roundById(state.loopRoundId) : null;
    if (!loop || !round) return null;
    const promptFile = this.deps.prompts.canonicalPromptPath(this.deps.configDir, loop.id);
    const source = this.deps.prompts.resolveLoopPrompt(promptFile);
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
    const round = this.deps.store.roundById(id);
    if (!round) return null;
    const loop = this.deps.store.get(round.loopId);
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

  private lastLine(loop: LoopRecord): string {
    if (loop.lastRunAt == null) return "This is the first round.";
    return `${new Date(loop.lastRunAt).toISOString()} ${loop.lastOutcome ?? "-"} (${loop.lastRunId ?? "-"})`;
  }

  create(input: {
    id?: string;
    title?: string | null;
    cron?: string;
    botId?: string | null;
    createdBy?: string | null;
  }): { refused?: string; id?: string } {
    const id = String(input.id ?? "");
    if (!isLoopId(id)) return { refused: "bad-loop-id" };
    const refused =
      validateSchedule({ cron: input.cron, nowMs: this.deps.now() }) ??
      validateLoopTitle(input.title) ??
      this.deps.prompts.validateLoopPrompt({ id, configDir: this.deps.configDir }) ??
      validateBotId(input.botId ?? "");
    if (refused) return { refused };
    if (this.deps.botExists && !this.deps.botExists(String(input.botId)))
      return { refused: "unknown-bot" };
    const loops = this.deps.store.list();
    if (loops.some((loop) => loop.id === id)) return { refused: "duplicate", id };
    if (activeLoopCount(loops) >= 20) return { refused: "too-many-loops" };
    const loop = createLoop({
      id,
      title: input.title,
      cron: input.cron,
      botId: String(input.botId),
      promptFile: this.deps.prompts.canonicalPromptPath(this.deps.configDir, id),
      createdBy: input.createdBy ?? null,
      now: this.deps.now(),
    });
    this.deps.store.insert(loop);
    return { id };
  }

  setState(id: string, state: string): { refused?: string; id?: string; state?: string } {
    const loop = this.deps.store.get(id);
    if (!loop) return { refused: "not-found" };
    if (!["armed", "paused"].includes(state)) return { refused: "bad-state" };
    new Loop(loop).setState(state as LoopState);
    this.deps.store.save(loop);
    return { id: loop.id, state: loop.state };
  }

  update(input: { id: string; cron?: string; title?: string | null; botId?: string }): {
    refused?: string;
    id?: string;
  } {
    const loop = this.deps.store.get(input.id);
    if (!loop) return { refused: "not-found" };
    if (input.cron !== undefined) {
      const refused = validateSchedule({ cron: input.cron, nowMs: this.deps.now() });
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
      const refused =
        validateBotId(botId) ??
        (this.deps.botExists && !this.deps.botExists(botId) ? "unknown-bot" : null);
      if (refused) return { refused };
      if (loopBotId(loop) !== botId) {
        const from = loopBotId(loop);
        loop.botId = botId;
        loop.failStreak = 0;
        this.deps.appendLog({ event: "loop-bot", loop: loop.id, from, to: botId });
      }
    }
    this.deps.store.save(loop);
    return { id: loop.id };
  }

  busy(loopId: string): boolean {
    return Boolean(this.deps.turns.activeForLoop(loopId));
  }

  purge(id: string): { refused?: string; id?: string; deleted?: boolean } {
    const loop = this.deps.store.get(id);
    if (!loop) return { refused: "not-found" };
    if (this.busy(id)) return { refused: "busy" };
    this.deps.store.purgeLoopRounds(id);
    this.deps.store.delete(id);
    this.deps.appendLog({ event: "loop-deleted", loop: id });
    return { id, deleted: true };
  }

  runRound(loop: LoopRecord, { trigger = "tick" }: { trigger?: string } = {}): Turn | null {
    const now = this.deps.now();
    const round = Number(loop.lastRound ?? 0) + 1;
    const runId = roundKeyFor(loop.id, round);
    const header = roundTitle(loop, round);
    const lateMs = loopLateMs(loop, now);
    const promptFile = this.deps.prompts.canonicalPromptPath(this.deps.configDir, loop.id);
    const source = this.deps.prompts.resolveLoopPrompt(promptFile);
    const ownerBot = loopBotId(loop);
    const record = this.deps.store.insertRound({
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
    const turn = this.deps.turns.create({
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
    this.deps.store.saveRound(record);
    new Loop(loop).recordRound(round, runId, now);
    this.deps.store.save(loop);
    this.deps.appendLog({
      event: "loop-round",
      loop: loop.id,
      runId,
      turn: turn.id,
      trigger,
      lateMs,
    });
    if (source.error) {
      turn.markFailed({
        at: this.deps.now(),
        errorCode: source.error,
        errorText: source.error,
      });
      this.deps.turns.save?.(turn);
      void this.settleRound(turn, {
        delivered: false,
        noop: false,
        messageId: null,
        channel: null,
      });
      return turn;
    }
    this.deps.requestDrain();
    return turn;
  }

  private async throttleNotice(loopId: string): Promise<void> {
    const now = this.deps.now();
    const last = this.deps.meta.get("loop_throttle_at");
    const lastAt = last == null ? null : Date.parse(last);
    const throttleMs = this.deps.throttleMs ?? LOOP_THROTTLE_MS;
    if (lastAt != null && Number.isFinite(lastAt) && now - lastAt < throttleMs) return;
    this.deps.meta.set("loop_throttle_at", new Date(now).toISOString());
    try {
      await this.deps.notices.emit({
        head: messageText("N2002", now),
        text: loopId,
        group: SYSTEM_GROUP,
        at: now,
      });
    } catch (error) {
      log("warn", "loop-throttle-notice", errorMessage(error));
    }
  }

  async startDue(nowMs: number = this.deps.now()): Promise<number> {
    let started = 0;
    const maxWorkers = this.deps.maxWorkers?.() ?? Number.POSITIVE_INFINITY;
    const running = this.deps.runningCount?.() ?? 0;
    for (const loop of this.deps.store.list()) {
      const openTurn = this.deps.turns.activeForLoop(loop.id);
      const reason = roundSkipReason({
        loop,
        nowMs,
        openTurn: Boolean(openTurn),
        running,
        maxWorkers,
        roundsLastHour: this.deps.store.countRoundsSince(nowMs - 3_600_000) + started,
        hourLimit: LOOP_ROUNDS_PER_HOUR,
      });
      if (reason === "throttled") {
        await this.throttleNotice(loop.id);
        continue;
      }
      if (reason === "busy") {
        new Loop(loop).markSkipped(nowMs);
        this.deps.store.save(loop);
        this.deps.appendLog({ event: "loop-skip", loop: loop.id });
        continue;
      }
      if (reason) continue;
      this.runRound(loop, { trigger: "tick" });
      started += 1;
    }
    return started;
  }

  async settleRound(turn: Turn, result: RoundDeliveryResult): Promise<void> {
    const round =
      turn.state.loopRoundId != null
        ? this.deps.store.roundById(turn.state.loopRoundId)
        : this.deps.store.roundByTurn(turn.id);
    if (!round) return;
    const loop = this.deps.store.get(round.loopId);
    const now = this.deps.now();
    let outcome: string;
    let countStreak = true;
    if (turn.state.status === "cancelled" || turn.state.status === "interrupted") {
      outcome = "cancelled";
      countStreak = false;
    } else if (turn.state.status === "failed" && !result.delivered) {
      outcome = turn.state.errorCode ? "failed" : result.noop ? "noop" : "failed";
    } else if (result.noop || turn.state.noop) {
      outcome = "noop";
    } else if (result.delivered && result.messageId) {
      outcome = "ok";
    } else {
      outcome = "failed";
      if (!turn.state.errorText) {
        turn.state.errorText = result.delivered ? "no-message-id" : "reply-failed";
        turn.state.updatedAt = now;
      }
    }
    round.status = turn.state.status;
    round.outcome = outcome;
    round.error = turn.state.errorText;
    round.finishedAt = now;
    round.channel = result.channel ?? round.channel;
    round.threadTs = round.threadTs ?? result.messageId;
    round.messageId = result.messageId ?? round.messageId;
    if (result.messageId && !round.rootMessageId) round.rootMessageId = result.messageId;
    this.deps.store.saveRound(round);
    if (loop) {
      new Loop(loop).recordOutcome(outcome, result.messageId, countStreak);
      if (countStreak && loop.failStreak >= 3 && loop.state === "armed") {
        new Loop(loop).pause();
        try {
          await this.deps.notices.emit({
            head: messageText("N2001", now),
            text: loop.id,
            group: SYSTEM_GROUP,
            at: now,
          });
        } catch (error) {
          log("warn", "loop-pause-notice", errorMessage(error));
        }
      }
      this.deps.store.save(loop);
    }
    this.deps.appendLog({
      event: "loop-round-finished",
      loop: round.loopId,
      round: round.round,
      turn: turn.id,
      outcome,
      output: truncateOutput(turn.state.resultText ?? "").length,
    });
  }
}
