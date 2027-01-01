import { utf8Bytes } from "../shared/bytes.ts";
import { log } from "../shared/log.ts";
import { errorMessage } from "../shared/errors.ts";
import { messageText } from "../notices/replies.ts";
import type { NoticeService } from "../notices/service.ts";
import type { Turn, TurnRequest } from "../turns/model.ts";
import { Schedule, type ScheduleKind } from "./model.ts";
import { ScheduleStore } from "./store.ts";

const RUNAWAY_PER_HOUR = 12;
const PROMPT_MAX_BYTES = 8 * 1024;
const DEFAULT_GRACE_MS = 6 * 3_600_000;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface ScheduleConversationTarget {
  channel: string;
  threadTs: string;
  rootText: string | null;
  rootMessageId: string | null;
  botId: string;
}

export interface ScheduleRoundTarget {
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
}

export interface ScheduleContexts {
  conversation(id: number): ScheduleConversationTarget | null;
  round(id: number): ScheduleRoundTarget | null;
}

export interface ScheduleTurns {
  create(request: TurnRequest): Turn;
  steerWake(request: TurnRequest): Promise<{ turnId: string } | null>;
  activeForConversation(conversationId: number): Turn | null;
  activeForRound(roundId: number): Turn | null;
}

export interface SchedulePrompts {
  writeJobPromptFile(userPromptsDir: string, name: string, prompt: string): string;
  jobPromptPath(userPromptsDir: string, name: string): string;
  promptFileExists(file: string): boolean;
}

export interface ScheduleServiceDeps {
  store: ScheduleStore;
  contexts: ScheduleContexts;
  turns: ScheduleTurns;
  prompts: SchedulePrompts;
  userPromptsDir: string;
  notices: NoticeService;
  now: () => number;
  requestDrain: () => void;
  appendLog: (record: Record<string, unknown>) => void;
}

export interface ScheduleInput {
  name?: string;
  prompt?: string;
  dueAt?: string | number | null;
  join?: boolean;
  graceMs?: number;
  conversationId?: number | null;
  roundId?: number | null;
  originTurnId?: string | null;
  originDepth?: number;
}

function parseTime(value: string | number | null | undefined): number | null {
  if (value == null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

export class ScheduleService {
  constructor(private readonly deps: ScheduleServiceDeps) {}

  list(): Schedule[] {
    return this.deps.store.list();
  }

  byName(name: string): Schedule | null {
    return this.deps.store.byName(name);
  }

  schedule(input: ScheduleInput): {
    ok?: boolean;
    rejected?: string;
    schedule?: string;
    turn?: string;
    outcome?: string;
  } {
    const now = this.deps.now();
    const name = String(input.name ?? "");
    if (!NAME_PATTERN.test(name)) return { rejected: "name-invalid" };
    const body = String(input.prompt ?? "").trim();
    if (!body) return { rejected: "empty-prompt" };
    if (utf8Bytes(body) > PROMPT_MAX_BYTES) return { rejected: "too-long" };
    if (
      this.deps.store.byName(name) ||
      this.deps.prompts.promptFileExists(
        this.deps.prompts.jobPromptPath(this.deps.userPromptsDir, name),
      )
    )
      return { rejected: "name-taken" };

    const conversationId = input.conversationId != null ? Number(input.conversationId) : null;
    const roundId = input.roundId != null ? Number(input.roundId) : null;
    if (conversationId == null && roundId == null) return { rejected: "unknown-target" };
    if (conversationId != null && !this.deps.contexts.conversation(conversationId))
      return { rejected: "unknown-conversation" };
    if (roundId != null && !this.deps.contexts.round(roundId)) return { rejected: "unknown-round" };

    const recent = this.deps.store.countRecentForTarget({
      conversationId,
      loopRoundId: roundId,
      sinceMs: now - 3_600_000,
    });
    if (recent >= RUNAWAY_PER_HOUR) return { rejected: "runaway" };

    const dueAt = parseTime(input.dueAt) ?? now;
    const graceMs = Number.isFinite(Number(input.graceMs))
      ? Number(input.graceMs)
      : DEFAULT_GRACE_MS;
    const kind: ScheduleKind = input.join ? "wake" : "schedule";
    const depth = (input.originDepth ?? 0) + 1;
    let promptFile: string;
    try {
      promptFile = this.deps.prompts.writeJobPromptFile(this.deps.userPromptsDir, name, body);
    } catch (error) {
      log("warn", "prompt-write", errorMessage(error));
      return { rejected: "write-failed" };
    }
    const schedule = new Schedule({
      id: this.deps.store.nextId(),
      name,
      kind,
      promptText: body,
      promptFile,
      dueAt,
      expiresAt: dueAt + graceMs,
      joinCurrent: kind === "wake",
      lateMs: null,
      waitLoggedAt: null,
      status: "scheduled",
      targetConversationId: conversationId,
      targetLoopRoundId: roundId,
      channel: null,
      thread: null,
      replyTo: null,
      botId: null,
      originTurnId: input.originTurnId ?? null,
      originDepth: depth,
      firedTurnId: null,
      errorCode: null,
      createdAt: now,
      updatedAt: now,
    });
    this.deps.store.insert(schedule);
    this.deps.appendLog({
      event: "schedule-created",
      schedule: schedule.id,
      name,
      kind,
      due: schedule.state.dueAt,
      conversation: conversationId,
      round: roundId,
      chain: depth,
    });
    if (dueAt <= now) {
      void this.fire(schedule).then((outcome) => {
        if (outcome === "fired" || outcome === "merged") this.deps.requestDrain();
      });
    }
    return {
      schedule: schedule.id,
      turn: schedule.state.firedTurnId ?? undefined,
      outcome: schedule.state.status,
    };
  }

  cancel(name: string): { rejected?: string; schedule?: string } {
    const schedule = this.deps.store.byName(String(name ?? ""));
    if (!schedule) return { rejected: "unknown" };
    if (schedule.state.status !== "scheduled") return { rejected: "already-started" };
    schedule.markCancelled(this.deps.now(), "cancelled");
    this.deps.store.save(schedule);
    this.deps.appendLog({ event: "schedule-cancelled", schedule: schedule.id, name });
    return { schedule: schedule.id };
  }

  private requestFor(schedule: Schedule, origin: "schedule" | "wake"): TurnRequest | null {
    const s = schedule.state;
    if (s.targetConversationId != null) {
      const target = this.deps.contexts.conversation(s.targetConversationId);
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
      const round = this.deps.contexts.round(s.targetLoopRoundId);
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

  async fire(schedule: Schedule): Promise<string> {
    const now = this.deps.now();
    const s = schedule.state;
    if (s.status !== "scheduled") return s.status;
    if (s.expiresAt != null && s.expiresAt < now) {
      schedule.markCancelled(now, "expired");
      this.deps.store.save(schedule);
      this.deps.appendLog({ event: "schedule-expired", schedule: schedule.id, name: s.name });
      return "expired";
    }
    const origin = s.kind === "wake" ? "wake" : "schedule";
    if (s.kind === "wake") {
      const request = this.requestFor(schedule, "wake");
      if (request) {
        const steered = await this.deps.turns.steerWake(request);
        if (steered) {
          schedule.markMerged(steered.turnId, now);
          this.deps.store.save(schedule);
          this.deps.appendLog({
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
      if (this.deps.turns.activeForConversation(s.targetConversationId)) {
        if (!s.waitLoggedAt) {
          schedule.markWaiting(now);
          this.deps.store.save(schedule);
          this.deps.appendLog({ event: "schedule-waiting", schedule: schedule.id, name: s.name });
        }
        return "waiting";
      }
    }
    if (s.targetLoopRoundId != null) {
      const round = this.deps.contexts.round(s.targetLoopRoundId);
      if (!round) return this.fail(schedule, "E4002");
      if (this.deps.turns.activeForRound(s.targetLoopRoundId)) {
        if (!s.waitLoggedAt) {
          schedule.markWaiting(now);
          this.deps.store.save(schedule);
          this.deps.appendLog({ event: "schedule-waiting", schedule: schedule.id, name: s.name });
        }
        return "waiting";
      }
      if (!(round.threadTs ?? round.messageId ?? round.rootMessageId) && !round.channel)
        return this.fail(schedule, "E4002");
    }
    const request = this.requestFor(schedule, origin);
    if (!request) return this.fail(schedule, "E4002");
    schedule.markFiring(now);
    this.deps.store.save(schedule);
    const turn = this.deps.turns.create(request);
    schedule.markFired(turn.id, now);
    this.deps.store.save(schedule);
    this.deps.appendLog({
      event: "schedule-fired",
      schedule: schedule.id,
      name: s.name,
      turn: turn.id,
      lateMs: now - (s.dueAt ?? now),
    });
    this.deps.requestDrain();
    return "fired";
  }

  private async fail(schedule: Schedule, code: string): Promise<string> {
    const now = this.deps.now();
    schedule.markFailed(code, now);
    this.deps.store.save(schedule);
    this.deps.appendLog({
      event: "schedule-failed",
      code,
      schedule: schedule.id,
      name: schedule.state.name,
    });
    try {
      await this.deps.notices.emit({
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

  async startDue(nowMs: number = this.deps.now()): Promise<number> {
    let touched = 0;
    const due = this.deps.store.due(nowMs);
    for (const schedule of due) {
      const outcome = await this.fire(schedule);
      if (outcome !== "waiting") touched += 1;
    }
    if (touched) this.deps.requestDrain();
    return touched;
  }
}
