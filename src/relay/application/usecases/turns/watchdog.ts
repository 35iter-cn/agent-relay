import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { messageText } from "../../../domain/notices/replies.ts";
import { SYSTEM_GROUP } from "../../../../shared/consts.ts";
import type { NoticeService } from "../notices/service.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnControl } from "./control.ts";
import type { TurnSettings } from "../../../domain/turns/settings.ts";

const STALL_GRACE_MS = 60_000;

export class TurnWatchdog {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly notices: NoticeService,
    private readonly turnControl: TurnControl,
    private readonly turnSettings: TurnSettings,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  async checkStalls(nowMs: number): Promise<void> {
    const { stallMs, toolStallMs, firstFrameMs } = this.turnSettings;
    for (const turn of this.turnCatalog.list()) {
      if (turn.state.status !== "running" || turn.state.stallNotifiedAt != null) continue;
      const state = turn.state;
      let reason: string | null = null;
      let silenceMs = 0;
      let lastActivityAt =
        state.lastActivityAt ??
        state.activityAt ??
        state.turnStartedAt ??
        state.startedAt ??
        state.createdAt;
      let tool: string | null = null;
      let runningMs: number | null = null;
      if (state.waitingFirstFrame && state.activityAt == null) {
        const waitingAt =
          state.turnWaitingAt ?? state.lease?.startedAt ?? state.startedAt ?? state.createdAt;
        silenceMs = nowMs - waitingAt;
        if (silenceMs >= firstFrameMs) reason = "first_frame";
        lastActivityAt = waitingAt;
      } else {
        const open = state.activityOpen as {
          name?: string;
          startedAt?: number;
          declaredMs?: number;
        } | null;
        lastActivityAt = state.activityAt ?? state.lastActivityAt ?? lastActivityAt;
        silenceMs = nowMs - lastActivityAt;
        const declared = Number(open?.declaredMs);
        if (Number.isFinite(declared) && declared > 0 && silenceMs < declared + STALL_GRACE_MS)
          continue;
        if (silenceMs >= (open ? toolStallMs : stallMs)) {
          reason = open ? "tool" : "silent";
          tool = open?.name ?? null;
          runningMs = open ? nowMs - (open.startedAt ?? lastActivityAt) : null;
        }
      }
      if (!reason) continue;
      turn.recordStall({ reason, tool, runningMs, silenceMs, at: nowMs, lastActivityAt });
      this.turnCatalog.save(turn);
      this.appendLog({
        event: "stall",
        turn: turn.id,
        conversation: state.conversationId,
        silenceMs,
        reason,
        tool,
        runningMs,
        pid: state.lease?.pid ?? null,
      });
      try {
        await this.notices.emit({
          head: messageText("N3001", nowMs),
          text: turn.id,
          group: SYSTEM_GROUP,
          botId: state.botId,
          at: nowMs,
        });
      } catch (error) {
        log("error", "stall-notify", errorMessage(error));
      }
    }
  }

  async checkLoopHealth(nowMs: number): Promise<void> {
    const {
      loopNoticeMs: noticeMs,
      loopRenoticeMs: renoticeMs,
      loopParkMs: parkMs,
      loopNoticeMax: maxNotices,
    } = this.turnSettings;
    for (const turn of this.turnCatalog.list()) {
      if (turn.state.origin !== "loop" || turn.state.status !== "running") continue;
      const started = turn.state.lease?.startedAt ?? turn.state.startedAt ?? turn.state.createdAt;
      const elapsed = nowMs - started;
      if (!Number.isFinite(elapsed)) continue;
      if (parkMs > 0 && elapsed >= parkMs) {
        if (turn.state.loopParkedAt) continue;
        const lastAt = turn.state.activityAt ?? turn.state.lastActivityAt ?? started;
        const parkedMinutes = Math.max(0, Math.round((lastAt - started) / 60_000));
        turn.parkLoop(nowMs, parkedMinutes, Number.isFinite(lastAt) ? lastAt : started);
        this.turnCatalog.save(turn);
        this.appendLog({
          event: "loop-parked",
          turn: turn.id,
          loop: turn.state.loopId,
          minutes: parkedMinutes,
        });
        await this.turnControl.interruptRunning(turn, "interrupted", "E5002");
        continue;
      }
      if (!(noticeMs > 0) || elapsed < noticeMs) continue;
      const count = turn.state.loopNoticeCount ?? 0;
      if (count >= maxNotices) continue;
      const lastAt = turn.state.loopNoticeAt;
      if (count > 0 && (lastAt == null || nowMs - lastAt < renoticeMs)) continue;
      turn.recordLoopNotice(nowMs, count + 1);
      this.turnCatalog.save(turn);
      this.appendLog({
        event: "loop-running-notice",
        turn: turn.id,
        loop: turn.state.loopId,
        elapsedMs: elapsed,
        count: turn.state.loopNoticeCount,
      });
      try {
        await this.notices.emit({
          head: messageText("N3002", nowMs),
          text: turn.id,
          group: SYSTEM_GROUP,
          botId: turn.state.botId,
          at: nowMs,
        });
      } catch (error) {
        log("error", "loop-running-notice", errorMessage(error));
      }
    }
  }
}
