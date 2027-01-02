import { utf8Bytes } from "../shared/bytes.ts";
import { log } from "../shared/log.ts";
import { errorMessage } from "../shared/errors.ts";
import type { ConversationCatalog } from "../conversations/catalog.ts";
import type { LoopRoundCatalog } from "../loops/catalog.ts";
import type { TurnEvents } from "../turns/events.ts";
import { Schedule, type ScheduleKind } from "./model.ts";
import type { FireSchedule } from "./fire-schedule.ts";
import type { ScheduleStore } from "./store.ts";
import { now as clockNow } from "../shared/clock.ts";

export interface SchedulePromptFiles {
  writeJobPromptFile(userPromptsDir: string, name: string, prompt: string): string;
  jobPromptPath(userPromptsDir: string, name: string): string;
  promptFileExists(file: string): boolean;
}

const RUNAWAY_PER_HOUR = 12;
const PROMPT_MAX_BYTES = 8 * 1024;
const DEFAULT_GRACE_MS = 6 * 3_600_000;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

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

export class CreateSchedule {
  constructor(
    private readonly scheduleStore: ScheduleStore,
    private readonly conversationCatalog: ConversationCatalog,
    private readonly loopRoundCatalog: LoopRoundCatalog,
    private readonly promptFiles: SchedulePromptFiles,
    private readonly userPromptsDir: string,
    private readonly appendLog: (record: Record<string, unknown>) => void,
    private readonly fireSchedule: FireSchedule,
    private readonly turnEvents: TurnEvents,
  ) {}

  execute(input: ScheduleInput): {
    ok?: boolean;
    rejected?: string;
    schedule?: string;
    turn?: string;
    outcome?: string;
  } {
    const now = clockNow();
    const name = String(input.name ?? "");
    if (!NAME_PATTERN.test(name)) return { rejected: "name-invalid" };
    const body = String(input.prompt ?? "").trim();
    if (!body) return { rejected: "empty-prompt" };
    if (utf8Bytes(body) > PROMPT_MAX_BYTES) return { rejected: "too-long" };
    if (
      this.scheduleStore.byName(name) ||
      this.promptFiles.promptFileExists(this.promptFiles.jobPromptPath(this.userPromptsDir, name))
    )
      return { rejected: "name-taken" };

    const conversationId = input.conversationId != null ? Number(input.conversationId) : null;
    const roundId = input.roundId != null ? Number(input.roundId) : null;
    if (conversationId == null && roundId == null) return { rejected: "unknown-target" };
    if (conversationId != null && !this.conversationCatalog.scheduleTarget(conversationId))
      return { rejected: "unknown-conversation" };
    if (roundId != null && !this.loopRoundCatalog.roundTarget(roundId))
      return { rejected: "unknown-round" };

    const recent = this.scheduleStore.countRecentForTarget({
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
      promptFile = this.promptFiles.writeJobPromptFile(this.userPromptsDir, name, body);
    } catch (error) {
      log("warn", "prompt-write", errorMessage(error));
      return { rejected: "write-failed" };
    }
    const schedule = new Schedule({
      id: this.scheduleStore.nextId(),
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
    this.scheduleStore.insert(schedule);
    this.appendLog({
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
      void this.fireSchedule.execute(schedule).then((outcome) => {
        if (outcome === "fired" || outcome === "merged") this.turnEvents.requestDrain();
      });
    }
    return {
      schedule: schedule.id,
      turn: schedule.state.firedTurnId ?? undefined,
      outcome: schedule.state.status,
    };
  }
}
