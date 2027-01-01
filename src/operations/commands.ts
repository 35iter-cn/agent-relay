import { parseAt } from "../shared/time.ts";
import { log } from "../shared/log.ts";
import { errorMessage } from "../shared/errors.ts";
import type { ChatPlatform } from "../shared/messaging.ts";
import type { NoticeService } from "../notices/service.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { SoulService } from "../souls/service.ts";
import type { ScheduleService } from "../schedules/service.ts";
import type { LoopService } from "../loops/service.ts";
import type { TurnService } from "../turns/service.ts";
import type { RestartService } from "./restart.ts";
import type { CommandInput, CommandResult } from "./command-types.ts";
import type { CommandFiles } from "./command-files.ts";

const COMMAND_TTL_MS = 10 * 60_000;

export interface CommandServiceDeps {
  files: CommandFiles;
  dir: string;
  platform: ChatPlatform;
  notices: NoticeService;
  conversations: ConversationService;
  souls: SoulService;
  schedules: ScheduleService;
  loops: LoopService;
  turns: TurnService;
  restart: RestartService;
  now: () => number;
  exitProcess: (code: number) => void;
  appendLog: (record: Record<string, unknown>) => void;
}

export class CommandService {
  constructor(private readonly deps: CommandServiceDeps) {}

  private botExists(botId: string): boolean {
    const bots = this.deps.platform.bots;
    if (!bots || !Object.keys(bots).length) return true;
    return Boolean(bots[botId]);
  }

  private resolveConversationId(command: CommandInput): number | null {
    if (command.conversationId != null) return Number(command.conversationId);
    return null;
  }

  async handle(command: CommandInput): Promise<CommandResult> {
    const op = String(command.op ?? "");
    const now = this.deps.now();
    switch (op) {
      case "turn-list": {
        const rows = this.deps.turns
          .list()
          .filter((turn) => {
            if (
              command.conversationId != null &&
              turn.state.conversationId !== Number(command.conversationId)
            )
              return false;
            if (command.scheduledOnly) return false;
            return true;
          })
          .map((turn) => ({
            id: turn.id,
            conversationId: turn.state.conversationId,
            loopId: turn.state.loopId,
            round: turn.state.loopRoundId,
            origin: turn.state.origin,
            status: turn.state.status,
            botId: turn.state.botId,
            createdAt: new Date(turn.state.createdAt).toISOString(),
            code: turn.state.errorCode,
            error: turn.state.errorText,
            result: turn.state.resultText,
          }));
        return { ok: true, rows };
      }
      case "turn-cancel": {
        const outcome = await this.deps.turns.cancelTurn({ turn: command.turn });
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected, ...outcome }
          : { ...outcome, ok: true };
      }
      case "turn-restart": {
        const outcome = await this.deps.turns.restartTurn({
          turn: command.turn,
          text: command.text ?? "",
        });
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected, ...outcome }
          : { ...outcome, ok: true };
      }
      case "turn-redeliver": {
        const outcome = await this.deps.turns.redeliver({
          turn: command.turn,
          conversation: command.conversationId ?? null,
        });
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected, ...outcome }
          : { ...outcome, ok: true };
      }
      case "schedule-create": {
        const outcome = this.deps.schedules.schedule({
          name: command.name,
          prompt: command.prompt,
          dueAt: command.dueAt,
          join: command.join,
          graceMs: command.graceMs,
          conversationId: command.conversationId ?? null,
          roundId: command.targetRoundId ?? command.roundId ?? null,
          originDepth: 0,
        });
        if (outcome.rejected) return { ok: false, refused: outcome.rejected, ...outcome };
        return { ...outcome, ok: true };
      }
      case "schedule-list": {
        const rows = this.deps.schedules.list().map((schedule) => ({
          id: schedule.id,
          name: schedule.state.name,
          kind: schedule.state.kind,
          status: schedule.state.status,
          dueAt: schedule.state.dueAt == null ? null : new Date(schedule.state.dueAt).toISOString(),
          conversationId: schedule.state.targetConversationId,
          roundId: schedule.state.targetLoopRoundId,
          turn: schedule.state.firedTurnId,
          code: schedule.state.errorCode,
        }));
        return { ok: true, rows };
      }
      case "schedule-cancel": {
        const outcome = this.deps.schedules.cancel(String(command.name ?? ""));
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected, ...outcome }
          : { ...outcome, ok: true };
      }
      case "loop-list": {
        return {
          ok: true,
          loops: this.deps.loops.list().map((loop) => ({
            id: loop.id,
            title: loop.title,
            cron: loop.cron,
            state: loop.state,
            botId: loop.botId,
            lastRound: loop.lastRound,
            lastRunAt: loop.lastRunAt == null ? null : new Date(loop.lastRunAt).toISOString(),
            lastOutcome: loop.lastOutcome,
            failStreak: loop.failStreak,
          })),
        };
      }
      case "loop-create": {
        const botId = String(command.botId ?? "").trim();
        if (!botId) return { ok: false, refused: "bot-required" };
        if (!this.botExists(botId)) return { ok: false, refused: "unknown-bot" };
        const outcome = this.deps.loops.create({
          id: command.id,
          title: command.title ?? null,
          cron: command.cron,
          botId,
          createdBy: command.by ?? null,
        });
        return outcome.refused
          ? { ok: false, refused: outcome.refused, ...outcome }
          : { ...outcome, ok: true };
      }
      case "loop-run": {
        const loop = this.deps.loops.get(String(command.id ?? ""));
        if (!loop) return { ok: false, refused: "not-found" };
        if (loop.state === "deleted") return { ok: false, refused: "deleted" };
        if (this.deps.loops.busy(loop.id)) return { ok: false, refused: "busy" };
        const turn = this.deps.loops.runRound(loop, { trigger: "manual" });
        return { ok: true, id: loop.id, turn: turn?.id ?? null };
      }
      case "loop-state": {
        const outcome = this.deps.loops.setState(
          String(command.id ?? ""),
          String(command.state ?? ""),
        );
        return outcome.refused
          ? { ok: false, refused: outcome.refused, ...outcome }
          : { ...outcome, ok: true };
      }
      case "loop-update": {
        const outcome = this.deps.loops.update({
          id: String(command.id ?? ""),
          ...(command.cron !== undefined ? { cron: command.cron } : {}),
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.botId !== undefined ? { botId: String(command.botId ?? "") } : {}),
        });
        return outcome.refused
          ? { ok: false, refused: outcome.refused, ...outcome }
          : { ...outcome, ok: true };
      }
      case "loop-delete": {
        const outcome = this.deps.loops.purge(String(command.id ?? ""));
        return outcome.refused
          ? { ok: false, refused: outcome.refused, ...outcome }
          : { ...outcome, ok: true };
      }
      case "loop-rounds":
      case "round-list": {
        const id = String(command.id ?? "");
        const rawRounds =
          op === "round-list"
            ? id
              ? this.deps.loops.rounds(id, Number(command.limit ?? 50))
              : this.deps.loops.allRounds()
            : this.deps.loops.rounds(id, Number(command.limit ?? 20));
        const rounds = rawRounds.map((round) => ({
          id: round.id,
          loopId: round.loopId,
          round: round.round,
          turn: round.turnId,
          status: round.status,
          outcome: round.outcome,
          trigger: round.trigger,
          startedAt: new Date(round.startedAt).toISOString(),
          finishedAt: round.finishedAt == null ? null : new Date(round.finishedAt).toISOString(),
          channel: round.channel,
          thread: round.threadTs,
          messageId: round.messageId,
          error: round.error,
        }));
        return { ok: true, rounds };
      }
      case "soul-list": {
        return { ok: true, souls: this.deps.souls.list() };
      }
      case "soul-show": {
        const soul = this.deps.souls.byName(String(command.name ?? ""));
        return soul ? { ok: true, soul } : { ok: false, refused: "unknown-soul" };
      }
      case "soul-set": {
        const outcome = this.deps.souls.save({
          name: String(command.name ?? ""),
          content: String(command.content ?? ""),
          createdBy: command.by ?? null,
        });
        return outcome.ok ? { ...outcome, ok: true } : { ok: false, refused: outcome.refused };
      }
      case "soul-delete": {
        const outcome = this.deps.souls.delete(String(command.name ?? ""));
        return outcome.ok ? { ...outcome, ok: true } : { ok: false, refused: outcome.refused };
      }
      case "soul-load":
      case "soul-unload": {
        const conversationId = this.resolveConversationId(command);
        if (conversationId == null) return { ok: false, refused: "no-conversation" };
        const name = op === "soul-unload" ? null : String(command.name ?? "");
        const outcome = this.deps.souls.bind(conversationId, name);
        return outcome.ok
          ? { ok: true, conversation: conversationId, soul: name }
          : { ok: false, refused: outcome.refused };
      }
      case "conversation-status": {
        const conversationId = this.resolveConversationId(command);
        if (conversationId == null) return { ok: false, refused: "no-conversation" };
        const conversation = this.deps.conversations.byId(conversationId);
        if (!conversation) return { ok: false, refused: "unknown-conversation" };
        const soul = this.deps.souls.forConversation(conversationId);
        return {
          ok: true,
          conversation: conversationId,
          agent_session_id: conversation.agentSessionId,
          reset_pending: conversation.state.resetPending,
          soul: soul?.name ?? null,
          thread: conversation.state.threadTs,
          channel: conversation.state.channel,
          bot_id: conversation.botId,
        };
      }
      case "conversation-reload": {
        const conversationId = this.resolveConversationId(command);
        if (conversationId == null) return { ok: false, refused: "no-conversation" };
        const ok = this.deps.conversations.requestReset(conversationId, "reload");
        this.deps.appendLog({ event: "conversation-reload", conversation: conversationId });
        return ok
          ? { ok: true, conversation: conversationId, takesEffect: "next-message" }
          : { ok: false, refused: "unknown-conversation" };
      }
      case "notice-emit": {
        const notice = await this.deps.notices.emit({
          head: command.head ?? "",
          text: command.text ?? "",
          prompt: command.prompt ?? "",
          channel: command.channel ?? null,
          group: command.group ?? "",
          thread: command.thread ?? null,
          botId: command.botId ?? null,
          at: now,
        });
        return { ok: true, id: notice.id, messageId: notice.messageId, channel: notice.channel };
      }
      case "notice-list": {
        return { ok: true, rows: this.deps.notices.all() };
      }
      case "notice-show": {
        const notice = this.deps.notices.get(String(command.id ?? command.name ?? ""));
        return notice ? { ok: true, notice } : { ok: false, refused: "unknown-notice" };
      }
      case "restart": {
        const waitMs = command.waitMs != null ? Number(command.waitMs) : undefined;
        const outcome = this.deps.restart.requestRestart({
          waitMs,
          reason: command.reason ?? "",
          by: command.by ?? "",
        });
        return { ...outcome, ok: true };
      }
      case "restart-cancel": {
        const outcome = this.deps.restart.cancelRestart({ by: command.by ?? "" });
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected, ...outcome }
          : { ...outcome, ok: true };
      }
      case "restart-status": {
        return { ok: true, restart: this.deps.restart.get() };
      }
      case "status-info": {
        return { ok: true, turns: this.deps.turns.busyCounts() };
      }
      case "stop": {
        return { ok: true };
      }
      default:
        log("warn", "command-unknown", op, "ignored");
        return { ok: false, refused: "unknown-command" };
    }
  }

  async drain(): Promise<number> {
    let names: string[] = [];
    try {
      names = this.deps.files.listCommandFiles(this.deps.dir);
    } catch {
      return 0;
    }
    let handled = 0;
    for (const name of names) {
      const file = this.deps.files.commandFilePath(this.deps.dir, name);
      let command: CommandInput | null = null;
      try {
        command = this.deps.files.readCommandJson(file);
      } catch {}
      try {
        this.deps.files.removeCommandFile(file);
      } catch {}
      if (!command) continue;
      const writtenAt = parseAt(command.at);
      if (writtenAt == null || this.deps.now() - writtenAt > COMMAND_TTL_MS) continue;
      let result: CommandResult;
      try {
        result = await this.handle(command);
      } catch (error) {
        log("error", "command", errorMessage(error));
        result = { ok: false, refused: "failed" };
      }
      try {
        this.deps.files.writeCommandResult(file, result);
      } catch (error) {
        log("warn", "command-result", errorMessage(error));
      }
      handled += 1;
      if (command.op === "stop") this.deps.exitProcess(0);
    }
    return handled;
  }
}
