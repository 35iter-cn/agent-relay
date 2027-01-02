import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { messageText } from "../../../domain/notices/replies.ts";
import type { NoticeService } from "../notices/service.ts";
import type { ConversationCatalog } from "../conversations/catalog.ts";
import type { LoopRoundCatalog } from "../loops/catalog.ts";
import type { SteerWake } from "../turns/intake.ts";
import type { TurnRequest } from "../../../domain/turns/model.ts";
import type { TurnCatalog } from "../turns/catalog.ts";
import type { TurnEvents } from "../turns/events.ts";
import { Schedule } from "../../../domain/schedules/model.ts";
import type { ScheduleRepository } from "../../ports/schedules.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class FireSchedule {
  constructor(
    private readonly scheduleStore: ScheduleRepository,
    private readonly conversationCatalog: ConversationCatalog,
    private readonly loopRoundCatalog: LoopRoundCatalog,
    private readonly turnCatalog: TurnCatalog,
    private readonly steerWake: SteerWake,
    private readonly notices: NoticeService,
    private readonly appendLog: (record: Record<string, unknown>) => void,
    private readonly turnEvents: TurnEvents,
  ) {}

  private requestFor(schedule: Schedule, origin: "schedule" | "wake"): TurnRequest | null {
    const s = schedule.state;
    if (s.targetConversationId != null) {
      const target = this.conversationCatalog.scheduleTarget(s.targetConversationId);
      if (!target) return null;
      return {
        origin,
        conversationId: s.targetConversationId,
        promptText: s.promptText,
        promptFile: s.promptFile,
        promptName: s.name,
        name: s.name,
        botId: target.botId,
        channel: target.channel,
        thread: target.threadTs,
        replyTo: target.rootMessageId ?? target.threadTs,
        messageId: null,
        rootText: target.rootText ?? s.promptText,
        authorId: "self",
        authorType: "bot",
        authorUsername: s.name,
        chain: s.originDepth,
        status: "queued",
      };
    }
    if (s.targetLoopRoundId != null) {
      const round = this.loopRoundCatalog.roundTarget(s.targetLoopRoundId);
      if (!round) return null;
      const thread = round.threadTs ?? round.messageId ?? round.rootMessageId;
      if (!thread && !round.channel) return null;
      return {
        origin,
        loopId: round.loopId,
        loopRoundId: round.id,
        promptText: s.promptText,
        promptFile: s.promptFile,
        promptName: s.name,
        name: s.name,
        botId: round.botId,
        channel: round.channel,
        thread,
        replyTo: thread,
        messageId: null,
        rootText: s.promptText,
        authorId: "self",
        authorType: "bot",
        authorUsername: s.name,
        chain: s.originDepth,
        status: "queued",
      };
    }
    return null;
  }

  async execute(schedule: Schedule): Promise<string> {
    const now = clockNow();
    const s = schedule.state;
    if (s.status !== "scheduled") return s.status;
    if (s.expiresAt != null && s.expiresAt < now) {
      schedule.markCancelled(now, "expired");
      this.scheduleStore.save(schedule);
      this.appendLog({ event: "schedule-expired", schedule: schedule.id, name: s.name });
      return "expired";
    }
    const origin = s.kind === "wake" ? "wake" : "schedule";
    if (s.kind === "wake") {
      const request = this.requestFor(schedule, "wake");
      if (request) {
        const steered = await this.steerWake.execute(request);
        if (steered) {
          schedule.markMerged(steered.turnId, now);
          this.scheduleStore.save(schedule);
          this.appendLog({
            event: "schedule-merged",
            schedule: schedule.id,
            name: s.name,
            into: steered.turnId,
          });
          return "merged";
        }
      }
    }
    if (s.targetConversationId != null) {
      if (this.turnCatalog.activeForConversation(s.targetConversationId)) {
        if (!s.waitLoggedAt) {
          schedule.markWaiting(now);
          this.scheduleStore.save(schedule);
          this.appendLog({ event: "schedule-waiting", schedule: schedule.id, name: s.name });
        }
        return "waiting";
      }
    }
    if (s.targetLoopRoundId != null) {
      const round = this.loopRoundCatalog.roundTarget(s.targetLoopRoundId);
      if (!round) return this.fail(schedule, "E4002");
      if (this.turnCatalog.activeForRound(s.targetLoopRoundId)) {
        if (!s.waitLoggedAt) {
          schedule.markWaiting(now);
          this.scheduleStore.save(schedule);
          this.appendLog({ event: "schedule-waiting", schedule: schedule.id, name: s.name });
        }
        return "waiting";
      }
      if (!(round.threadTs ?? round.messageId ?? round.rootMessageId) && !round.channel)
        return this.fail(schedule, "E4002");
    }
    const request = this.requestFor(schedule, origin);
    if (!request) return this.fail(schedule, "E4002");
    schedule.markFiring(now);
    this.scheduleStore.save(schedule);
    const turn = this.turnCatalog.create(request);
    schedule.markFired(turn.id, now);
    this.scheduleStore.save(schedule);
    this.appendLog({
      event: "schedule-fired",
      schedule: schedule.id,
      name: s.name,
      turn: turn.id,
      lateMs: now - (s.dueAt ?? now),
    });
    this.turnEvents.requestDrain();
    return "fired";
  }

  private async fail(schedule: Schedule, code: string): Promise<string> {
    const now = clockNow();
    schedule.markFailed(code, now);
    this.scheduleStore.save(schedule);
    this.appendLog({
      event: "schedule-failed",
      code,
      schedule: schedule.id,
      name: schedule.state.name,
    });
    try {
      await this.notices.emit({
        head: messageText(code, now),
        group: "system",
        channel: schedule.state.channel,
        botId: schedule.state.botId,
        at: now,
      });
    } catch (error) {
      log("warn", "schedule-failed-notice", errorMessage(error));
    }
    return "failed";
  }
}
