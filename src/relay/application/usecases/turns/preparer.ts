import { readFileSync } from "node:fs";
import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { formatSlackTs } from "../../../../shared/time.ts";
import type { InboundDelivery } from "../../../../shared/messaging.ts";
import type { SlackWorkspace } from "../../ports/slack.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { NoticeService } from "../notices/service.ts";
import type { PromptInbound, PromptLoop, Prompts, PromptSoul } from "./prompts.ts";
import type { LoopRoundCatalog } from "../loops/catalog.ts";
import type { TurnCatalog } from "./catalog.ts";
import {
  isFinished,
  type Turn,
  type TurnLoopInfo,
  type TurnRequest,
  type TurnState,
} from "../../../domain/turns/model.ts";
import type { TurnSettings } from "../../../domain/turns/settings.ts";
import type { WorkerPool } from "./worker-pool.ts";
import type { SoulCatalog } from "../souls/catalog.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class TurnPreparer {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly conversations: ConversationService,
    private readonly soulCatalog: SoulCatalog,
    private readonly notices: NoticeService,
    private readonly prompts: Prompts,
    private readonly slackWorkspace: SlackWorkspace,
    private readonly loopRoundCatalog: LoopRoundCatalog,
    private readonly turnSettings: TurnSettings,
    private readonly workerPool: WorkerPool,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  promptInbound(turn: TurnState, inbound?: InboundDelivery): PromptInbound {
    if (!inbound) return { ...turn, text: turn.promptText, key: "" };
    return {
      ...turn,
      text: inbound.text,
      rootText: inbound.rootText,
      channel: inbound.channel,
      authorId: inbound.authorId,
      authorUsername: inbound.authorUsername,
      authorType: inbound.authorType,
      authorBotId: inbound.authorBotId,
      mentioned: inbound.mentioned,
      dedupeId: inbound.dedupeId,
      messageId: inbound.messageId,
      thread: inbound.thread,
      replyTo: inbound.replyTo,
      attachments: inbound.attachments,
      botId: inbound.botId,
      key: "",
    };
  }

  requestInbound(request: TurnRequest): PromptInbound {
    return {
      promptText: request.promptText,
      text: request.promptText,
      rootText: request.rootText ?? request.promptText,
      channel: request.channel ?? null,
      thread: request.thread ?? null,
      replyTo: request.replyTo ?? null,
      messageId: request.messageId ?? null,
      authorId: request.authorId ?? "self",
      authorUsername: request.authorUsername ?? null,
      authorType: request.authorType ?? "bot",
      authorBotId: request.authorBotId ?? null,
      mentioned: request.mentioned ?? [],
      attachments: request.attachments ?? [],
      botId: request.botId ?? null,
      name: request.name ?? null,
      promptFile: request.promptFile ?? null,
      noticeId: request.noticeId ?? null,
      key: "",
    } as PromptInbound;
  }

  private loopInfoFor(turn: Turn): TurnLoopInfo | null {
    return this.loopRoundCatalog.turnInfo(turn);
  }

  promptForTurn(
    turn: Turn,
    reload: { reason: string; previous: unknown } | null,
    full: boolean,
  ): string {
    const inbound = { ...turn.state, text: turn.state.promptText, key: "" } as PromptInbound;
    const base = { adapter: this.slackWorkspace, inbound, reload };
    const loop = this.loopInfoFor(turn);
    if (turn.state.origin === "loop" && loop) {
      const loopBlob: PromptLoop = {
        id: loop.id,
        title: loop.title,
        round: loop.round,
        last: loop.last,
        promptFile: loop.promptFile,
        trigger: loop.trigger,
      };
      return this.prompts.loopRound({ ...base, loop: loopBlob });
    }
    if (turn.state.origin === "schedule" || turn.state.origin === "wake") {
      const brief = turn.state.promptFile
        ? (() => {
            try {
              return readFileSync(turn.state.promptFile, "utf8").trim() || turn.state.promptText;
            } catch {
              return turn.state.promptText;
            }
          })()
        : turn.state.promptText;
      return this.prompts.scheduled({
        ...base,
        task_kind: turn.state.origin,
        schedule_name: String(turn.state.name ?? "").trim(),
        schedule_at: String(turn.state.dueAt ?? "").trim(),
        schedule_late_seconds:
          Number(turn.state.lateMs) > 0 ? String(Math.round(Number(turn.state.lateMs) / 1000)) : "",
        schedule_ts: formatSlackTs(clockNow()),
        brief,
      });
    }
    if (turn.state.noticeId != null) {
      const notice = this.notices.get(`ntc-${turn.state.noticeId}`);
      if (notice) return this.prompts.noticeReply({ ...base, notice });
    }
    if (!full && turn.state.conversationId != null) {
      return this.prompts.turnMessage({ adapter: this.slackWorkspace, inbound });
    }
    const soul =
      turn.state.conversationId != null
        ? this.soulCatalog.forConversation(turn.state.conversationId)
        : null;
    const soulArg: PromptSoul | null = soul ? { name: soul.name, content: soul.content } : null;
    return this.prompts.conversation({ ...base, soul: soulArg });
  }

  private lastTurnEndedAt(conversationId: number, excludeTurnId: string): number | null {
    const turns = this.turnCatalog
      .list()
      .filter(
        (turn) =>
          turn.state.conversationId === conversationId &&
          turn.id !== excludeTurnId &&
          isFinished(turn.state),
      );
    if (!turns.length) return null;
    return Math.max(...turns.map((turn) => turn.state.updatedAt));
  }

  async prepareConversationTurn(
    turn: Turn,
  ): Promise<{ reload: { reason: string; previous: unknown } | null; full: boolean }> {
    const conversationId = turn.state.conversationId;
    if (conversationId == null) return { reload: null, full: true };
    const conversation = this.conversations.byId(conversationId);
    if (!conversation) return { reload: null, full: true };
    const now = clockNow();
    const resetPending = conversation.state.resetPending;
    const lastEnded = this.lastTurnEndedAt(conversationId, turn.id);
    const idle = lastEnded != null && now - lastEnded > this.turnSettings.reloadIdleMs;
    if (resetPending || idle) {
      const reason = resetPending ? (conversation.state.resetReason ?? "reset") : "idle";
      const previous = conversation.agentSessionId;
      const key = this.workerPool.workerKeyFor(turn.state);
      const entry = this.workerPool.get(key);
      if (entry) {
        try {
          await entry.worker.close();
        } catch (error) {
          log("warn", "session-reset-close", errorMessage(error));
        }
        this.workerPool.drop(key);
      }
      this.conversations.blankAgentSessions(conversationId);
      this.conversations.clearReset(conversationId);
      const fresh = this.conversations.byId(conversationId);
      if (fresh && fresh.state.agentSessionId)
        this.conversations.adoptSession(conversationId, null);
      this.appendLog({
        event: "session-reset",
        conversation: conversationId,
        reason,
        session: previous,
      });
      return { reload: { reason, previous }, full: true };
    }
    return { reload: null, full: !conversation.agentSessionId };
  }
}
