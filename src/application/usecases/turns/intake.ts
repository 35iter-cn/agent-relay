import { log } from "../../../shared/log.ts";
import { errorMessage } from "../../../shared/errors.ts";
import { messageText } from "../../../domain/notices/replies.ts";
import { SYSTEM_GROUP } from "../../../shared/consts.ts";
import { formatSlackTs } from "../../../shared/time.ts";
import type { ExpandAttachments } from "../../ports/files.ts";
import type { InboundDelivery } from "../../../shared/messaging.ts";
import type { SlackWorkspace } from "../../ports/slack.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { NoticeService } from "../notices/service.ts";
import { parseNoticeId, type Notice as NoticeModel } from "../../../domain/notices/model.ts";
import type { Prompts } from "./prompts.ts";
import { isFinished, type TurnRequest } from "../../../domain/turns/model.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnControl } from "./control.ts";
import type { TurnEvents } from "./events.ts";
import type { TurnPreparer } from "./preparer.ts";
import type { TurnProgress } from "./progress.ts";
import type { TurnSettings } from "../../../domain/turns/settings.ts";
import type { WorkerPool } from "./worker-pool.ts";
import { now } from "../../../shared/clock.ts";

export class AcceptInbound {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly turnEvents: TurnEvents,
    private readonly turnPreparer: TurnPreparer,
    private readonly conversations: ConversationService,
    private readonly notices: NoticeService,
    private readonly prompts: Prompts,
    private readonly slackWorkspace: SlackWorkspace,
    private readonly workerPool: WorkerPool,
    private readonly turnControl: TurnControl,
    private readonly turnProgress: TurnProgress,
    private readonly turnSettings: TurnSettings,
    private readonly expandAttachments: ExpandAttachments,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  private allowsJoin(inbound: InboundDelivery): boolean {
    return inbound.relayed !== true;
  }

  private async deliverAsSteer(inbound: InboundDelivery, conversationId: number): Promise<boolean> {
    if (!this.allowsJoin(inbound)) return false;
    const active = this.turnCatalog.activeForConversation(conversationId);
    if (!active || active.state.status !== "running") return false;
    const entry = this.workerPool.entryForConversation(conversationId);
    if (!entry || entry.worker.exited()) return false;
    const probed = await this.workerPool.probe(entry);
    if (probed.kind !== "busy") return false;
    if (entry.worker.steerMode === "none") return false;
    const prompt = this.prompts.steerMessage({
      adapter: this.slackWorkspace,
      inbound: this.turnPreparer.promptInbound(active.state, inbound),
    });
    const payload = this.expandAttachments({
      prompt,
      attachments: inbound.attachments,
      includeText: false,
    });
    let disposition: string | null = null;
    try {
      disposition = await entry.worker.steer(payload);
    } catch (error) {
      log("warn", "steer", errorMessage(error));
    }
    if (!disposition) return false;
    this.turnCatalog.addSteer(active.id, {
      ts: inbound.dedupeId,
      messageId: inbound.messageId,
      at: now(),
      text: inbound.text,
      disposition,
      kind: "conversation",
    });
    this.appendLog({
      event: "steer",
      turn: active.id,
      conversation: conversationId,
      disposition,
    });
    return true;
  }

  private async replaceRunning(inbound: InboundDelivery, conversationId: number): Promise<boolean> {
    if (!this.allowsJoin(inbound)) return false;
    const active = this.turnCatalog.activeForConversation(conversationId);
    if (!active || active.state.status !== "running") return false;
    const entry = this.workerPool.entryForConversation(conversationId);
    if (!entry || entry.worker.exited() || entry.worker.steerMode !== "none") return false;
    this.appendLog({ event: "interject-cancel", turn: active.id, conversation: conversationId });
    await this.turnControl.interruptRunning(active, "interrupted");
    try {
      await entry.worker.abort?.();
    } catch (error) {
      log("warn", "interject-abort", errorMessage(error));
    }
    return true;
  }

  private async acceptNoticeReply(
    inbound: InboundDelivery,
    conversationId: number,
    notice: NoticeModel,
  ): Promise<string> {
    const thread = inbound.thread || notice.messageId || inbound.replyTo || inbound.messageId || "";
    if (thread && thread !== this.conversations.byId(conversationId)?.state.threadTs) {
      const conv = this.conversations.ensure({
        channel: inbound.channel ?? "",
        threadTs: thread,
        botId: inbound.botId,
        rootText: notice.text,
        rootMessageId: thread,
        origin: "notice",
      });
      conversationId = conv.id;
    }
    const turn = this.turnCatalog.create({
      origin: "human",
      conversationId,
      promptText: inbound.text,
      dedupeId: inbound.dedupeId,
      botId: inbound.botId,
      channel: inbound.channel,
      thread,
      replyTo: inbound.replyTo ?? thread,
      messageId: inbound.messageId,
      rootText: notice.text,
      authorId: inbound.authorId,
      authorBotId: inbound.authorBotId,
      authorUsername: inbound.authorUsername,
      authorType: inbound.authorType,
      mentioned: inbound.mentioned,
      attachments: inbound.attachments,
      noticeId: parseNoticeId(notice.id),
      status: "queued",
    });
    this.appendLog({
      event: "notice-reply",
      turn: turn.id,
      conversation: conversationId,
      notice: notice.id,
    });
    void this.turnProgress.start(turn);
    this.turnEvents.requestDrain();
    return "accepted";
  }

  async execute(inbound: InboundDelivery): Promise<string> {
    const conversation = this.conversations.ensure({
      channel: inbound.channel ?? "",
      threadTs: inbound.thread,
      botId: inbound.botId,
      rootText: inbound.rootText,
      rootMessageId: inbound.thread,
      origin: "user",
    });
    const conversationId = conversation.id;
    if (inbound.dedupeId) {
      const existing = this.turnCatalog.byDedupe(inbound.dedupeId);
      if (existing && !isFinished(existing.state)) {
        log("ignore", "duplicate-in-flight", existing.id);
        return "accepted";
      }
      if (existing) {
        log("ignore", "duplicate", inbound.dedupeId);
        return "duplicate";
      }
    }
    const explicit = Array.isArray(inbound.mentioned) && inbound.mentioned.length > 0;
    const notice = inbound.relayed || explicit ? null : this.notices.match(inbound.replyIds ?? []);
    if (notice) return this.acceptNoticeReply(inbound, conversationId, notice);
    if (await this.deliverAsSteer(inbound, conversationId)) return "steered";
    if (await this.replaceRunning(inbound, conversationId)) {
      // interrupted, fall through and accept the new queued turn
    }
    const active = this.turnCatalog.activeForConversation(conversationId);
    if (this.turnCatalog.queuedCount() >= this.turnSettings.backlogLimit) {
      this.appendLog({
        event: "queue-backlog",
        conversation: conversationId,
        dedupe: inbound.dedupeId,
      });
      this.notices
        .emit({
          head: messageText("N4001", now()),
          group: SYSTEM_GROUP,
          at: now(),
        })
        .catch(() => {});
      return "backlog";
    }
    const turn = this.turnCatalog.create({
      origin: "human",
      conversationId,
      promptText: inbound.text,
      dedupeId: inbound.dedupeId,
      botId: inbound.botId,
      channel: inbound.channel,
      thread: inbound.thread,
      replyTo: inbound.replyTo ?? inbound.thread,
      messageId: inbound.messageId,
      rootText: inbound.rootText,
      authorId: inbound.authorId,
      authorBotId: inbound.authorBotId,
      authorUsername: inbound.authorUsername,
      authorType: inbound.authorType,
      mentioned: inbound.mentioned,
      attachments: inbound.attachments,
      status: "queued",
    });
    if (active && active.state.status === "running") turn.state.waitFor = "settled";
    this.turnCatalog.save(turn);
    this.appendLog({
      event: "accepted",
      turn: turn.id,
      conversation: conversationId,
      bot: inbound.botId,
    });
    void this.turnProgress.start(turn);
    this.turnEvents.requestDrain();
    return "accepted";
  }
}

export class SteerWake {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly turnPreparer: TurnPreparer,
    private readonly prompts: Prompts,
    private readonly slackWorkspace: SlackWorkspace,
    private readonly workerPool: WorkerPool,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  async execute(request: TurnRequest): Promise<{ turnId: string } | null> {
    if (request.conversationId == null) return null;
    const active = this.turnCatalog.activeForConversation(request.conversationId);
    if (!active || active.state.status !== "running") return null;
    const entry = this.workerPool.entryForConversation(request.conversationId);
    if (!entry || entry.worker.exited()) return null;
    const probed = await this.workerPool.probe(entry);
    if (probed.kind !== "busy") return null;
    if (entry.worker.steerMode === "none") return null;
    const prompt = this.prompts.scheduledSteer({
      adapter: this.slackWorkspace,
      inbound: this.turnPreparer.requestInbound(request),
      task_kind: "wake",
      schedule_name: String(request.name ?? ""),
      schedule_at: String(request.dueAt ?? ""),
      schedule_late_seconds:
        Number(request.lateMs) > 0 ? String(Math.round(Number(request.lateMs) / 1000)) : "",
      schedule_ts: formatSlackTs(now()),
      brief: String(request.promptText ?? ""),
    });
    let disposition: string | null = null;
    try {
      disposition = await entry.worker.steer({ text: prompt });
    } catch (error) {
      log("warn", "steer", errorMessage(error));
    }
    if (!disposition) return null;
    this.turnCatalog.addSteer(active.id, {
      ts: request.name ?? null,
      messageId: null,
      at: now(),
      text: request.promptText,
      disposition,
      kind: "wake",
    });
    this.appendLog({
      event: "steer",
      turn: active.id,
      conversation: request.conversationId,
      disposition,
      kind: "wake",
    });
    return { turnId: active.id };
  }
}
