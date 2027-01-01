import { log } from "../shared/log.ts";
import { errorMessage } from "../shared/errors.ts";
import { replyText, messageText } from "../notices/replies.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { formatSlackTs } from "../slack/time.ts";
import type { Timers, TimerHandle } from "../shared/clock.ts";
import { readFileSync } from "node:fs";
import type { ChatPlatform, InboundDelivery, ReplyTarget } from "../shared/messaging.ts";
import type { NoticeService } from "../notices/service.ts";
import { parseNoticeId, type Notice as NoticeModel } from "../notices/model.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { SoulStore } from "../souls/store.ts";
import type { DeliveryService } from "../delivery/service.ts";
import type { DeliveryTarget } from "../delivery/model.ts";
import type { Prompts, PromptInbound, PromptLoop, PromptSoul } from "./prompts.ts";
import { expandAttachments } from "../infra/fs/attachments.ts";
import { INTERACTION_REQUEST, workerKindFromBin } from "../workers/kind.ts";
import type { InteractionRecord, SpawnFn, WorkerFactory, WorkerHandle } from "../workers/types.ts";
import type { RoundDeliveryResult } from "../loops/service.ts";
import {
  Turn,
  isConversationOrigin,
  isFinished,
  type TurnLoopInfo,
  type TurnRequest,
  type TurnState,
} from "./model.ts";
export type { TurnLoopInfo };
import { TurnStore } from "./store.ts";
import { ASK_DECLINE_LIMIT } from "../shared/consts.ts";

const DEFER_RETRY_MS = 30_000;
const NO_QUOTA_STOP = "rate_limit";
const STALL_GRACE_MS = 60_000;
const BACKLOG_LIMIT = 200;

export interface TurnLimits {
  workerIdleMs?: number;
  reloadIdleMs?: number;
  syntheticSettleMs?: number;
  syntheticToolMaxMs?: number;
  stallMs?: number;
  toolStallMs?: number;
  stallCheckMs?: number;
  firstFrameMs?: number;
  loopNoticeMs?: number;
  loopRenoticeMs?: number;
  loopParkMs?: number;
  loopNoticeMax?: number;
  tickMs?: number;
  deliveryRetryMs?: number;
}

export interface TurnServiceDeps {
  store: TurnStore;
  conversations: ConversationService;
  souls: SoulStore;
  delivery: DeliveryService;
  notices: NoticeService;
  prompts: Prompts;
  platform: ChatPlatform;
  workerFactoryForKind: (kind: string) => WorkerFactory;
  instanceId: string;
  now: () => number;
  timers: Timers;
  spawn?: SpawnFn;
  workerEnv: () => Record<string, string>;
  cwd: string;
  maxWorkers: number;
  appendLog: (record: Record<string, unknown>) => void;
  requestDrain?: () => void;
  loopInfo?: (turn: Turn) => TurnLoopInfo | null;
  roundTarget?: (roundId: number) => {
    id: number;
    loopId: string;
    round: number;
    title: string;
    botId: string;
    channel: string | null;
    threadTs: string | null;
    messageId: string | null;
    rootMessageId: string | null;
  } | null;
  onRoundSettled?: (turn: Turn, result: RoundDeliveryResult) => Promise<void> | void;
  readStartTicks?: (pid: unknown) => string | null;
  probeAlive?: (pid: unknown) => boolean;
  kill?: (pid: number, signal?: string) => void;
  limits?: TurnLimits;
  backlogLimit?: number;
}

interface WorkerEntry {
  key: string;
  worker: WorkerHandle;
  conversationId: number | null;
  loopRoundId: number | null;
  botId: string | null;
  session: string;
  channel: string | null;
  thread: string | null;
  handler: ((record: InteractionRecord) => void) | null;
  turnId: string | null;
  run: {
    text: string;
    stopReason: string | null;
    frames: number;
    settle?: (outcome: Outcome) => void;
    settled?: Promise<Outcome>;
  };
  orphanTurnId: string | null;
  orphanText: string;
  offEvent: () => void;
  idleTimer?: TimerHandle;
}

interface Outcome {
  handled?: boolean;
  exit?: boolean;
  code?: number | null;
  signal?: string | null;
  aborted?: boolean;
  stopReason?: string | null;
}

export class TurnService {
  private readonly workers = new Map<string, WorkerEntry>();
  private readonly running = new Map<string, Promise<unknown>>();
  private drainPromise: Promise<void> | null = null;
  private drainRequested = false;

  constructor(private readonly deps: TurnServiceDeps) {}

  private get limits(): Required<Pick<TurnLimits, "workerIdleMs" | "reloadIdleMs">> & TurnLimits {
    return {
      workerIdleMs: 24 * 3_600_000,
      reloadIdleMs: 30 * 60_000,
      ...(this.deps.limits ?? {}),
    };
  }

  private fresh(id: string): Turn | null {
    return this.deps.store.get(id);
  }

  private workerKeyFor(input: {
    conversationId: number | null;
    loopRoundId: number | null;
    id: string;
  }): string {
    if (input.conversationId != null) return `conversation:${input.conversationId}`;
    if (input.loopRoundId != null) return `round:${input.loopRoundId}`;
    return `turn:${input.id}`;
  }

  private appendLog(record: Record<string, unknown>): void {
    this.deps.appendLog(record);
  }

  save(turn: Turn): void {
    this.deps.store.save(turn);
  }

  create(request: TurnRequest): Turn {
    const now = this.deps.now();
    const id = this.deps.store.nextId();
    const state: TurnState = {
      id,
      conversationId: request.conversationId ?? null,
      loopId: request.loopId ?? null,
      loopRoundId: request.loopRoundId ?? null,
      origin: request.origin,
      status: request.status ?? "queued",
      promptText: String(request.promptText ?? ""),
      promptFile: request.promptFile ?? null,
      promptName: request.promptName ?? null,
      name: request.name ?? null,
      dedupeId: request.dedupeId ?? null,
      botId: request.botId ?? null,
      channel: request.channel ?? null,
      thread: request.thread ?? null,
      replyTo: request.replyTo ?? null,
      messageId: request.messageId ?? null,
      rootText: String(request.rootText ?? request.promptText ?? ""),
      boundKey: request.boundKey ?? null,
      channelPost: request.channelPost ?? null,
      authorId: request.authorId ?? null,
      authorBotId: request.authorBotId ?? null,
      authorUsername: request.authorUsername ?? null,
      authorType: request.authorType ?? null,
      mentioned: request.mentioned ?? [],
      attachments: request.attachments ?? [],
      noticeId: request.noticeId ?? null,
      noticeSent: false,
      createdAt: now,
      updatedAt: now,
      dueAt: request.dueAt ?? null,
      expiresAt: request.expiresAt ?? null,
      lateMs: request.lateMs ?? null,
      elapsedMs: null,
      attempts: 1,
      retryAt: null,
      emptyRetryAt: request.emptyRetryAt ?? null,
      waitFor: null,
      waitLoggedAt: null,
      errorCode: null,
      errorText: null,
      resultText: null,
      raw: null,
      noop: false,
      auto: request.auto ?? null,
      mergedInto: request.mergedInto ?? null,
      retriedBy: null,
      chain: request.chain ?? 0,
      agentSessionId: request.agentSessionId ?? null,
      instanceId: null,
      lease: null,
      startedAt: null,
      turnStartedAt: null,
      turnWaitingAt: null,
      waitingFirstFrame: false,
      activityOpen: null,
      activityAt: null,
      lastActivityAt: null,
      stallNotifiedAt: null,
      stallSilenceMs: null,
      stallReason: null,
      stallTool: null,
      stallRunningMs: null,
      stallCancelled: false,
      askDeclines: 0,
      askDeclinedAt: null,
      askRestart: false,
      loopNoticeAt: null,
      loopNoticeCount: 0,
      loopParkedAt: null,
      parkedRoundMinutes: null,
      cutoffAt: null,
      cutoffBasis: null,
      autoTerminated: null,
    };
    return this.deps.store.insert(new Turn(state));
  }

  activeForConversation(conversationId: number): Turn | null {
    return this.deps.store.activeForConversation(conversationId);
  }

  activeForRound(roundId: number): Turn | null {
    return (
      this.deps.store
        .listNonFinished()
        .find((turn) => turn.state.loopRoundId === roundId && !isFinished(turn.state)) ?? null
    );
  }

  activeForLoop(loopId: string): Turn | null {
    return (
      this.deps.store
        .listNonFinished()
        .find(
          (turn) =>
            turn.state.loopId === loopId && isConversationOrigin(turn.state.origin) === false,
        ) ?? null
    );
  }

  latestForRound(roundId: number): Turn | null {
    return this.deps.store.latestForRound(roundId);
  }

  latestForConversation(conversationId: number): Turn | null {
    return this.deps.store.latestForConversation(conversationId);
  }

  byId(id: string): Turn | null {
    return this.deps.store.get(id);
  }

  list(): Turn[] {
    return this.deps.store.list();
  }

  requestDrain(): void {
    if (this.drainPromise) {
      this.drainRequested = true;
      return;
    }
    this.drainPromise = this.drain()
      .catch((error) => log("error", "drain", errorMessage(error)))
      .finally(() => {
        this.drainPromise = null;
        if (this.drainRequested) {
          this.drainRequested = false;
          this.requestDrain();
        }
      });
  }

  private progressContext(turn: TurnState): ReplyTarget {
    return {
      turnId: turn.id,
      channel: turn.channel,
      thread: turn.thread ?? turn.replyTo,
      replyTo: turn.replyTo ?? turn.thread,
      botId: turn.botId,
    };
  }

  private async startProgress(turn: Turn): Promise<void> {
    try {
      await this.deps.platform.onProgress(this.progressContext(turn.state));
    } catch (error) {
      log("warn", "progress", errorMessage(error));
    }
  }

  private async clearProgress(turn: TurnState): Promise<void> {
    try {
      await this.deps.platform.onProgressDone(this.progressContext(turn));
    } catch (error) {
      log("warn", "progress-done", errorMessage(error));
    }
  }

  async acceptInbound(inbound: InboundDelivery): Promise<string> {
    const conversation = this.deps.conversations.ensure({
      channel: inbound.channel ?? "",
      threadTs: inbound.thread,
      botId: inbound.botId,
      rootText: inbound.rootText,
      rootMessageId: inbound.thread,
      origin: "user",
    });
    const conversationId = conversation.id;
    if (inbound.dedupeId) {
      const existing = this.deps.store.byDedupe(inbound.dedupeId);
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
    const notice =
      inbound.relayed || explicit ? null : this.deps.notices.match(inbound.replyIds ?? []);
    if (notice) return this.acceptNoticeReply(inbound, conversationId, notice);
    if (await this.deliverAsSteer(inbound, conversationId)) return "steered";
    if (await this.replaceRunning(inbound, conversationId)) {
      // interrupted, fall through and accept the new queued turn
    }
    const active = this.activeForConversation(conversationId);
    if (this.deps.store.queuedCount() >= (this.deps.backlogLimit ?? BACKLOG_LIMIT)) {
      this.appendLog({
        event: "queue-backlog",
        conversation: conversationId,
        dedupe: inbound.dedupeId,
      });
      this.deps.notices
        .emit({
          head: messageText("N4001", this.deps.now()),
          group: SYSTEM_GROUP,
          at: this.deps.now(),
        })
        .catch(() => {});
      return "backlog";
    }
    const turn = this.create({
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
    this.deps.store.save(turn);
    this.appendLog({
      event: "accepted",
      turn: turn.id,
      conversation: conversationId,
      bot: inbound.botId,
    });
    void this.startProgress(turn);
    this.requestDrain();
    return "accepted";
  }

  private async acceptNoticeReply(
    inbound: InboundDelivery,
    conversationId: number,
    notice: NoticeModel,
  ): Promise<string> {
    const thread = inbound.thread || notice.messageId || inbound.replyTo || inbound.messageId || "";
    if (thread && thread !== this.deps.conversations.byId(conversationId)?.state.threadTs) {
      const conv = this.deps.conversations.ensure({
        channel: inbound.channel ?? "",
        threadTs: thread,
        botId: inbound.botId,
        rootText: notice.text,
        rootMessageId: thread,
        origin: "notice",
      });
      conversationId = conv.id;
    }
    const turn = this.create({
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
    this.requestDrain();
    return "accepted";
  }

  private workerEntryForConversation(conversationId: number): WorkerEntry | null {
    return this.workers.get(`conversation:${conversationId}`) ?? null;
  }

  private async probeEntry(entry: WorkerEntry): Promise<{ kind: string; pending: number }> {
    if (!entry.worker || entry.worker.exited()) return { kind: "absent", pending: 0 };
    let snapshot = null;
    try {
      snapshot = await entry.worker.state({ timeoutMs: 2_000 });
    } catch {
      snapshot = null;
    }
    if (!snapshot) return { kind: "stale", pending: 0 };
    if (snapshot.isStreaming) return { kind: "busy", pending: 0 };
    return { kind: "idle", pending: Number(snapshot.pendingMessageCount ?? 0) };
  }

  private allowsJoin(inbound: InboundDelivery): boolean {
    return inbound.relayed !== true;
  }

  private async deliverAsSteer(inbound: InboundDelivery, conversationId: number): Promise<boolean> {
    if (!this.allowsJoin(inbound)) return false;
    const active = this.activeForConversation(conversationId);
    if (!active || active.state.status !== "running") return false;
    const entry = this.workerEntryForConversation(conversationId);
    if (!entry || entry.worker.exited()) return false;
    const probed = await this.probeEntry(entry);
    if (probed.kind !== "busy") return false;
    if (entry.worker.steerMode === "none") return false;
    const prompt = this.deps.prompts.steerMessage({
      adapter: this.deps.platform,
      inbound: this.promptInbound(active.state, inbound),
    });
    const payload = expandAttachments({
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
    this.deps.store.addSteer(active.id, {
      ts: inbound.dedupeId,
      messageId: inbound.messageId,
      at: this.deps.now(),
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
    const active = this.activeForConversation(conversationId);
    if (!active || active.state.status !== "running") return false;
    const entry = this.workerEntryForConversation(conversationId);
    if (!entry || entry.worker.exited() || entry.worker.steerMode !== "none") return false;
    this.appendLog({ event: "interject-cancel", turn: active.id, conversation: conversationId });
    await this.interruptRunning(active, "interrupted");
    try {
      await entry.worker.abort?.();
    } catch (error) {
      log("warn", "interject-abort", errorMessage(error));
    }
    return true;
  }

  async steerWake(request: TurnRequest): Promise<{ turnId: string } | null> {
    if (request.conversationId == null) return null;
    const active = this.activeForConversation(request.conversationId);
    if (!active || active.state.status !== "running") return null;
    const entry = this.workerEntryForConversation(request.conversationId);
    if (!entry || entry.worker.exited()) return null;
    const probed = await this.probeEntry(entry);
    if (probed.kind !== "busy") return null;
    if (entry.worker.steerMode === "none") return null;
    const prompt = this.deps.prompts.scheduledSteer({
      adapter: this.deps.platform,
      inbound: this.requestInbound(request),
      task_kind: "wake",
      schedule_name: String(request.name ?? ""),
      schedule_at: String(request.dueAt ?? ""),
      schedule_late_seconds:
        Number(request.lateMs) > 0 ? String(Math.round(Number(request.lateMs) / 1000)) : "",
      schedule_ts: formatSlackTs(this.deps.now()),
      brief: String(request.promptText ?? ""),
    });
    let disposition: string | null = null;
    try {
      disposition = await entry.worker.steer({ text: prompt });
    } catch (error) {
      log("warn", "steer", errorMessage(error));
    }
    if (!disposition) return null;
    this.deps.store.addSteer(active.id, {
      ts: request.name ?? null,
      messageId: null,
      at: this.deps.now(),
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

  private promptInbound(turn: TurnState, inbound?: InboundDelivery): PromptInbound {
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

  private requestInbound(request: TurnRequest): PromptInbound {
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
    if (!this.deps.loopInfo) return null;
    return this.deps.loopInfo(turn);
  }

  private promptForTurn(
    turn: Turn,
    reload: { reason: string; previous: unknown } | null,
    full: boolean,
  ): string {
    const inbound = { ...turn.state, text: turn.state.promptText, key: "" } as PromptInbound;
    const base = { adapter: this.deps.platform, inbound, reload };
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
      return this.deps.prompts.loopRound({ ...base, loop: loopBlob });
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
      return this.deps.prompts.scheduled({
        ...base,
        task_kind: turn.state.origin,
        schedule_name: String(turn.state.name ?? "").trim(),
        schedule_at: String(turn.state.dueAt ?? "").trim(),
        schedule_late_seconds:
          Number(turn.state.lateMs) > 0 ? String(Math.round(Number(turn.state.lateMs) / 1000)) : "",
        schedule_ts: formatSlackTs(this.deps.now()),
        brief,
      });
    }
    if (turn.state.noticeId != null) {
      const notice = this.deps.notices.get(`ntc-${turn.state.noticeId}`);
      if (notice) return this.deps.prompts.noticeReply({ ...base, notice });
    }
    if (!full && turn.state.conversationId != null) {
      return this.deps.prompts.turnMessage({ adapter: this.deps.platform, inbound });
    }
    const soul =
      turn.state.conversationId != null
        ? this.deps.souls.forConversation(turn.state.conversationId)
        : null;
    const soulArg: PromptSoul | null = soul ? { name: soul.name, content: soul.content } : null;
    return this.deps.prompts.conversation({ ...base, soul: soulArg });
  }

  private lastTurnEndedAt(conversationId: number, excludeTurnId: string): number | null {
    const turns = this.deps.store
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

  private async prepareConversationTurn(
    turn: Turn,
  ): Promise<{ reload: { reason: string; previous: unknown } | null; full: boolean }> {
    const conversationId = turn.state.conversationId;
    if (conversationId == null) return { reload: null, full: true };
    const conversation = this.deps.conversations.byId(conversationId);
    if (!conversation) return { reload: null, full: true };
    const now = this.deps.now();
    const resetPending = conversation.state.resetPending;
    const lastEnded = this.lastTurnEndedAt(conversationId, turn.id);
    const idle = lastEnded != null && now - lastEnded > (this.limits.reloadIdleMs ?? 30 * 60_000);
    if (resetPending || idle) {
      const reason = resetPending ? (conversation.state.resetReason ?? "reset") : "idle";
      const previous = conversation.agentSessionId;
      const key = this.workerKeyFor(turn.state);
      const entry = this.workers.get(key);
      if (entry) {
        try {
          await entry.worker.close();
        } catch (error) {
          log("warn", "session-reset-close", errorMessage(error));
        }
        this.dropWorkerEntry(key);
      }
      this.deps.conversations.store.blankAgentSessions(conversationId);
      this.deps.conversations.clearReset(conversationId);
      const fresh = this.deps.conversations.byId(conversationId);
      if (fresh && fresh.state.agentSessionId)
        this.deps.conversations.adoptSession(conversationId, null);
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

  private dropWorkerEntry(key: string): void {
    const entry = this.workers.get(key);
    if (!entry) return;
    if (entry.idleTimer) this.deps.timers.clearTimeout(entry.idleTimer);
    try {
      entry.offEvent();
    } catch {}
    this.workers.delete(key);
  }

  private async acquireWorker(turn: Turn): Promise<WorkerEntry> {
    const key = this.workerKeyFor(turn.state);
    const existing = this.workers.get(key);
    if (existing && !existing.worker.exited()) return existing;
    if (existing) this.dropWorkerEntry(key);
    const conversation =
      turn.state.conversationId != null
        ? this.deps.conversations.byId(turn.state.conversationId)
        : null;
    const botId = turn.state.botId ?? "pi";
    const bot = this.deps.platform.bots[botId] ?? Object.values(this.deps.platform.bots)[0];
    const bin = bot?.agent ?? this.deps.platform.piBin;
    const kind = workerKindFromBin(bin);
    const resumeSessionId = conversation?.agentSessionId ?? turn.state.agentSessionId ?? null;
    const session = conversation
      ? conversation.workerSession()
      : `round:${turn.state.loopRoundId ?? turn.id}`;
    const factory = this.deps.workerFactoryForKind(kind);
    const created = factory({
      bin,
      session,
      cwd: this.deps.cwd,
      env: this.deps.workerEnv(),
      botId,
      deps: {
        ...(this.deps.spawn ? { spawn: this.deps.spawn } : {}),
      },
      idleMs: this.limits.workerIdleMs,
      ...(resumeSessionId ? { resumeSessionId } : {}),
    });
    const entry: WorkerEntry = {
      key,
      worker: created,
      conversationId: turn.state.conversationId,
      loopRoundId: turn.state.loopRoundId,
      botId: turn.state.botId,
      session,
      channel: turn.state.channel,
      thread: turn.state.thread,
      handler: null,
      turnId: null,
      run: { text: "", stopReason: null, frames: 0 },
      orphanTurnId: null,
      orphanText: "",
      offEvent: () => {},
    };
    const offEvent = created.onEvent((record) => {
      this.onWorkerEvent(entry, record);
    });
    entry.offEvent = offEvent;
    this.workers.set(key, entry);
    const snapshot = await created.state();
    const reportedId = snapshot?.sessionId ?? null;
    if (reportedId) {
      this.deps.conversations.recordHarnessSession({
        conversationId: turn.state.conversationId,
        turnId: turn.id,
        sessionId: reportedId,
      });
      const live = this.fresh(turn.id);
      if (live && live.state.agentSessionId !== reportedId) {
        live.state.agentSessionId = reportedId;
        this.deps.store.save(live);
      }
      this.appendLog({
        event: reportedId === resumeSessionId ? "pi-session" : "pi-session-adopted",
        turn: turn.id,
        session: reportedId,
      });
    }
    return entry;
  }

  private onWorkerEvent(entry: WorkerEntry, record: InteractionRecord): void {
    if (entry.handler) {
      entry.handler(record);
      return;
    }
    this.onOrphanEvent(entry, record);
  }

  private onOrphanEvent(entry: WorkerEntry, record: InteractionRecord): void {
    if (record.type === INTERACTION_REQUEST) {
      this.appendLog({
        event: "ask-declined",
        turn: null,
        method: record.method ?? null,
        toolCallId: record.toolCallId ?? null,
        outcome: record.declinedWith ?? null,
      });
      return;
    }
    if (record.type === "turn_start") {
      if (!entry.orphanTurnId) this.openOrphanTurn(entry);
      return;
    }
    if (record.type === "turn_settled") {
      if (!entry.orphanTurnId) this.openOrphanTurn(entry);
      entry.orphanText = String(record.text ?? "");
      void this.finishOrphanTurn(entry);
    }
  }

  private openOrphanTurn(entry: WorkerEntry): Turn | null {
    const now = this.deps.now();
    if (entry.conversationId != null) {
      if (this.activeForConversation(entry.conversationId)) return null;
      const conversation = this.deps.conversations.byId(entry.conversationId);
      if (!conversation) return null;
      const turn = this.create({
        origin: "auto_wake",
        conversationId: entry.conversationId,
        promptText: "",
        botId: conversation.botId,
        channel: conversation.state.channel,
        thread: conversation.state.threadTs,
        replyTo: conversation.state.rootMessageId ?? conversation.state.threadTs,
        rootText: conversation.state.rootText ?? "",
        status: "running",
        auto: "auto-wake",
      });
      turn.markRunningStart(now, now);
      this.deps.store.save(turn);
      entry.orphanTurnId = turn.id;
      entry.orphanText = "";
      this.deps.conversations.setActiveTurn(entry.conversationId, turn.id);
      void this.startProgress(turn);
      this.appendLog({
        event: "synthetic-open",
        turn: turn.id,
        conversation: entry.conversationId,
      });
      return turn;
    }
    if (entry.loopRoundId != null) {
      if (this.activeForRound(entry.loopRoundId)) return null;
      const round = this.deps.roundTarget?.(entry.loopRoundId) ?? null;
      if (!round) return null;
      const thread = round.threadTs ?? round.messageId ?? round.rootMessageId;
      const turn = this.create({
        origin: "auto_wake",
        loopId: round.loopId,
        loopRoundId: round.id,
        promptText: "",
        botId: round.botId,
        channel: round.channel,
        thread,
        replyTo: thread,
        rootText: "",
        status: "running",
        auto: "auto-wake",
      });
      turn.markRunningStart(now, now);
      this.deps.store.save(turn);
      entry.orphanTurnId = turn.id;
      entry.orphanText = "";
      void this.startProgress(turn);
      this.appendLog({ event: "synthetic-open", turn: turn.id, round: round.id });
      return turn;
    }
    return null;
  }

  private async finishOrphanTurn(entry: WorkerEntry): Promise<void> {
    const turnId = entry.orphanTurnId;
    if (!turnId) return;
    entry.orphanTurnId = null;
    const turn = this.fresh(turnId);
    if (!turn) return;
    const text = entry.orphanText.trim();
    const now = this.deps.now();
    if (!text) {
      turn.markQuiet(now);
      this.deps.store.save(turn);
      if (turn.state.conversationId != null)
        this.deps.conversations.setActiveTurn(turn.state.conversationId, null);
      await this.clearProgress(turn.state);
      this.appendLog({ event: "answer-quiet", turn: turn.id });
      return;
    }
    turn.markAnswered(now, text, null);
    this.deps.store.save(turn);
    await this.deliverTurn(turn, text);
  }

  private async runTurnFlow(turnId: string): Promise<void> {
    const turn = this.fresh(turnId);
    if (!turn || isFinished(turn.state)) return;
    try {
      const prep = await this.prepareConversationTurn(turn);
      let live = this.fresh(turnId);
      if (!live) return;
      const prompt = this.promptForTurn(live, prep.reload, prep.full);
      if (!String(prompt ?? "").trim()) {
        this.appendLog({ event: "empty-prompt", turn: turn.id });
        const now = this.deps.now();
        const failed = live;
        failed.markFailed({
          at: now,
          errorCode: "E1001",
          errorText: "empty-prompt",
          raw: "empty-prompt",
        });
        this.deps.store.save(failed);
        await this.finishTurnWithoutDelivery(failed);
        return;
      }
      let entry: WorkerEntry;
      try {
        entry = await this.acquireWorker(live);
      } catch (error) {
        log("error", "rpc-handshake", errorMessage(error));
        const now = this.deps.now();
        const failed = this.fresh(turnId) ?? live;
        failed.markFailed({
          at: now,
          errorCode: "E2001",
          errorText: errorMessage(error),
          raw: errorMessage(error),
        });
        this.deps.store.save(failed);
        await this.finishTurnWithoutDelivery(failed);
        return;
      }
      const run = { text: "", stopReason: null as string | null, frames: 0 };
      let settle: ((value: Outcome) => void) | undefined;
      let settled = new Promise<Outcome>((resolve) => {
        settle = resolve;
      });
      entry.run = { ...run, settle, settled };
      entry.turnId = turnId;
      entry.handler = (record) => {
        if (record.type === "turn_settled") {
          const text = String(record.text ?? "");
          entry.run.text = text;
          entry.run.stopReason = record.stopReason ?? null;
          const liveTurn = this.fresh(turnId);
          if (liveTurn) {
            liveTurn.clearWaiting();
            this.deps.store.save(liveTurn);
          }
          this.appendLog({
            event: "turn-settled",
            turn: turnId,
            stopReason: entry.run.stopReason,
            via: record.via ?? null,
            promptId: record.promptId ?? null,
            chars: text.length,
            emptyRetry: Boolean(liveTurn?.state.emptyRetryAt),
          });
          if (entry.run.stopReason === "length")
            this.appendLog({ event: "answer-truncated", turn: turnId });
          settle!({
            aborted: Boolean(record.aborted) || this.fresh(turnId)?.state.status === "interrupted",
            stopReason: entry.run.stopReason,
          });
          return;
        }
        if (record.type === "turn_waiting") {
          const liveTurn = this.fresh(turnId);
          if (liveTurn && !isFinished(liveTurn.state)) {
            liveTurn.waitForFrame(this.deps.now());
            this.deps.store.save(liveTurn);
          }
          return;
        }
        if (record.type === "turn_start") {
          const liveTurn = this.fresh(turnId);
          if (liveTurn && liveTurn.state.waitingFirstFrame) {
            liveTurn.beginFrames(this.deps.now());
            this.deps.store.save(liveTurn);
          }
          return;
        }
        if (record.type === INTERACTION_REQUEST) {
          void this.noteInteractionRequest(turnId, entry, record).catch((error) =>
            log("warn", "ask-declined", errorMessage(error)),
          );
          return;
        }
        if (record.type === "tool_execution_start") {
          const liveTurn = this.fresh(turnId);
          if (!liveTurn) return;
          const now = this.deps.now();
          if (liveTurn.state.waitingFirstFrame) liveTurn.beginFrames(now);
          liveTurn.recordActivity(now, {
            name: record.toolName ?? null,
            startedAt: now,
            declaredMs: null,
            callIds: [record.toolCallId].filter(Boolean),
            head: String(record.args ?? "").slice(0, 120),
            tools: [],
          });
          this.deps.store.save(liveTurn);
          return;
        }
        if (record.type === "session_activity") {
          const liveTurn = this.fresh(turnId);
          if (!liveTurn) return;
          const now = this.deps.now();
          if (liveTurn.state.waitingFirstFrame) liveTurn.beginFrames(now);
          liveTurn.markProgress(now);
          this.deps.store.save(liveTurn);
          return;
        }
        if (record.type === "tool_execution_end") {
          const liveTurn = this.fresh(turnId);
          if (!liveTurn) return;
          liveTurn.recordActivity(this.deps.now(), null);
          this.deps.store.save(liveTurn);
          return;
        }
        if (
          record.type === "message_start" ||
          record.type === "message_update" ||
          record.type === "turn_end"
        ) {
          const liveTurn = this.fresh(turnId);
          if (!liveTurn) return;
          const now = this.deps.now();
          if (liveTurn.state.waitingFirstFrame) liveTurn.beginFrames(now);
          else liveTurn.markProgress(now);
          this.deps.store.save(liveTurn);
        }
      };
      const offExit = entry.worker.onExit(({ code, signal }) =>
        settle!({ exit: true, code, signal }),
      );
      live = this.fresh(turnId) ?? live;
      live.bindLease({
        pid: entry.worker.pid ?? null,
        startTicks:
          entry.worker.pid && this.deps.readStartTicks
            ? this.deps.readStartTicks(entry.worker.pid)
            : null,
        poolId: entry.worker.poolId ?? null,
        sessionId: entry.worker.acpSessionId ?? null,
        startedAt: this.deps.now(),
      });
      this.deps.store.save(live);

      let disposition = "started";
      try {
        const expanded = expandAttachments({
          prompt,
          attachments: live.state.attachments,
          includeText: false,
        });
        disposition = await entry.worker.prompt(expanded);
      } catch (error) {
        entry.handler = null;
        entry.turnId = null;
        offExit();
        this.scheduleIdleClose(entry);
        if (this.isBusyError(error)) {
          this.deferTurn(turnId, errorMessage(error));
          return;
        }
        const now = this.deps.now();
        const current = this.fresh(turnId) ?? live;
        current.markFailed({
          at: now,
          errorCode: "E3001",
          errorText: errorMessage(error),
          raw: errorMessage(error),
        });
        this.deps.store.save(current);
        await this.finishTurnWithoutDelivery(current);
        return;
      }

      let outcome: Outcome = disposition === "handled" ? { handled: true } : await settled;
      while ((this.fresh(turnId)?.state.askRestart ?? false) && !outcome.handled) {
        const current = this.fresh(turnId);
        if (!current) break;
        current.clearAskRestart(this.deps.now());
        this.deps.store.save(current);
        entry.run.text = "";
        entry.run.stopReason = null;
        settled = new Promise<Outcome>((resolve) => {
          settle = resolve;
        });
        entry.run.settle = settle;
        try {
          await entry.worker.prompt({ text: this.deps.prompts.message("ask-unavailable.md") });
          outcome = await settled;
        } catch (error) {
          log("warn", "ask-restart", errorMessage(error));
          break;
        }
      }
      const currentAfter = this.fresh(turnId);
      if (
        !entry.run.text &&
        !outcome.exit &&
        !outcome.handled &&
        !outcome.aborted &&
        currentAfter &&
        isConversationOrigin(currentAfter.state.origin) &&
        currentAfter.state.origin !== "loop" &&
        !currentAfter.state.emptyRetryAt &&
        (entry.run.stopReason ?? outcome.stopReason) !== NO_QUOTA_STOP
      ) {
        const probed = await this.probeEntry(entry);
        if (probed.kind === "idle" && probed.pending === 0) {
          const liveTurn = this.fresh(turnId);
          if (liveTurn) {
            liveTurn.markEmptyRetry(this.deps.now());
            this.deps.store.save(liveTurn);
            entry.run.text = "";
            entry.run.stopReason = null;
            settled = new Promise<Outcome>((resolve) => {
              settle = resolve;
            });
            entry.run.settle = settle;
            try {
              await entry.worker.prompt({ text: this.deps.prompts.message("empty-retry.md") });
              outcome = await settled;
            } catch (error) {
              log("warn", "empty-retry", errorMessage(error));
            }
          }
        }
      }
      entry.handler = null;
      entry.turnId = null;
      offExit();
      this.scheduleIdleClose(entry);
      this.releaseWaitingTurns(entry);
      const stopReason = entry.run.stopReason ?? outcome.stopReason ?? null;
      const liveTurn = this.fresh(turnId);
      if (!liveTurn) return;
      if (isFinished(liveTurn.state)) {
        await this.finishTurnWithoutDelivery(liveTurn);
        return;
      }
      const now = this.deps.now();
      if (outcome.handled) {
        liveTurn.markHandled(now);
        this.deps.store.save(liveTurn);
        await this.clearProgress(liveTurn.state);
        if (liveTurn.state.loopRoundId != null) {
          await this.deps.onRoundSettled?.(liveTurn, {
            delivered: false,
            noop: true,
            messageId: null,
            channel: null,
          });
        }
        await this.finishTurnWithoutDelivery(liveTurn);
        return;
      }
      if (outcome.exit) {
        const tail = entry.worker.stderrTail().trim().split("\n").slice(-10).join("\n");
        liveTurn.markFailed({
          at: now,
          errorCode: "E2002",
          errorText: "process exited",
          raw: tail || null,
        });
        this.deps.store.save(liveTurn);
        await this.finishTurnWithoutDelivery(liveTurn);
        return;
      }
      if (outcome.aborted || stopReason === "error") {
        liveTurn.markFailed({
          at: now,
          errorCode: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          errorText: stopReason ?? "aborted",
          raw: entry.run.text || `stop=${stopReason ?? "aborted"}`,
        });
        this.deps.store.save(liveTurn);
        await this.finishTurnWithoutDelivery(liveTurn);
        return;
      }
      if (!entry.run.text) {
        if (liveTurn.state.origin === "loop" && stopReason !== NO_QUOTA_STOP) {
          liveTurn.markAnswered(now, "", null);
          this.deps.store.save(liveTurn);
          await this.deliverTurn(liveTurn, "");
          return;
        }
        liveTurn.markFailed({
          at: now,
          errorCode: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          errorText: stopReason ?? "stop",
          raw: `stop=${stopReason ?? "stop"}`,
        });
        this.deps.store.save(liveTurn);
        await this.finishTurnWithoutDelivery(liveTurn);
        return;
      }
      liveTurn.markAnswered(now, entry.run.text, entry.run.text);
      this.deps.store.save(liveTurn);
      await this.deliverTurn(liveTurn, entry.run.text);
    } catch (error) {
      log("error", "execute", errorMessage(error));
      const current = this.fresh(turnId);
      if (current && !isFinished(current.state)) {
        current.markFailed({
          at: this.deps.now(),
          errorCode: "E2001",
          errorText: errorMessage(error),
        });
        this.deps.store.save(current);
        await this.finishTurnWithoutDelivery(current);
      }
    } finally {
      const final = this.fresh(turnId);
      if (final && !isFinished(final.state) && final.state.status === "running") {
        // safety net: never leave a running turn stuck if the flow returned early
      }
    }
  }

  private releaseWaitingTurns(entry: WorkerEntry): void {
    const turns = this.deps.store.queued();
    for (const turn of turns) {
      if (turn.state.waitFor !== "settled") continue;
      if (
        (entry.conversationId != null && turn.state.conversationId === entry.conversationId) ||
        (entry.loopRoundId != null && turn.state.loopRoundId === entry.loopRoundId)
      ) {
        turn.state.waitFor = null;
        this.deps.store.save(turn);
      }
    }
    this.requestDrain();
  }

  private isBusyError(error: unknown): boolean {
    return /already processing|rpc-timeout prompt/i.test(errorMessage(error));
  }

  private deferTurn(turnId: string, error: string): void {
    const turn = this.fresh(turnId);
    if (!turn) return;
    const now = this.deps.now();
    turn.defer({ retryAt: now + DEFER_RETRY_MS, at: now });
    turn.state.errorText = error;
    this.deps.store.save(turn);
    if (turn.state.conversationId != null)
      this.deps.conversations.setActiveTurn(turn.state.conversationId, null);
    this.appendLog({
      event: "deferred",
      turn: turn.id,
      attempts: turn.state.attempts,
      retryAt: turn.state.retryAt,
    });
    const timer = this.deps.timers.setTimeout(() => this.requestDrain(), DEFER_RETRY_MS);
    timer.unref?.();
  }

  async noteInteractionRequest(
    turnId: string,
    entry: WorkerEntry,
    record: InteractionRecord,
  ): Promise<void> {
    const turn = this.fresh(turnId);
    if (!turn) return;
    const now = this.deps.now();
    const n = turn.recordAskDecline(now);
    this.deps.store.save(turn);
    let steered: string | null = null;
    if (n >= ASK_DECLINE_LIMIT) {
      this.appendLog({ event: "ask-limit", turn: turnId, n });
      try {
        await entry.worker.abort?.();
      } catch (error) {
        log("warn", "ask-abort", errorMessage(error));
      }
    } else if (entry.worker.steerMode === "native") {
      try {
        steered =
          (await entry.worker.steer({ text: this.deps.prompts.message("ask-unavailable.md") })) ??
          null;
      } catch (error) {
        log("warn", "ask-steer", errorMessage(error));
      }
    } else {
      turn.requestAskRestart();
      this.deps.store.save(turn);
      try {
        await entry.worker.abort?.();
      } catch (error) {
        log("warn", "ask-abort", errorMessage(error));
      }
    }
    this.appendLog({
      event: "ask-declined",
      turn: turnId,
      harness: entry.worker.kind ?? null,
      method: record.method ?? null,
      toolCallId: record.toolCallId ?? null,
      outcome: record.declinedWith ?? null,
      steer: steered,
      restart: turn.state.askRestart === true,
      n,
    });
  }

  private deliveryTargetFor(turn: TurnState, loop: TurnLoopInfo | null): DeliveryTarget {
    if (turn.origin === "loop" || (turn.loopRoundId != null && !turn.channel)) {
      const roundThread = turn.thread ?? turn.replyTo;
      if (roundThread) {
        return {
          kind: "reply",
          channel: turn.channel,
          thread: roundThread,
          replyTo: roundThread,
          botId: turn.botId ?? loop?.botId ?? "pi",
          group: null,
          title: null,
        };
      }
      return {
        kind: "notice",
        channel: null,
        thread: null,
        replyTo: null,
        botId: turn.botId ?? loop?.botId ?? "pi",
        group: "loop",
        title: loop ? `${loop.title || loop.id} · round ${loop.round}` : null,
      };
    }
    if (turn.loopRoundId != null) {
      const thread = turn.thread ?? turn.replyTo;
      if (thread) {
        return {
          kind: "reply",
          channel: turn.channel,
          thread,
          replyTo: thread,
          botId: turn.botId ?? loop?.botId ?? "pi",
          group: null,
          title: null,
        };
      }
      return {
        kind: "notice",
        channel: turn.channel,
        thread: null,
        replyTo: null,
        botId: turn.botId ?? loop?.botId ?? "pi",
        group: "loop",
        title: loop ? `${loop.title || loop.id} · round ${loop.round}` : null,
      };
    }
    const thread = turn.thread ?? turn.replyTo;
    return {
      kind: "reply",
      channel: turn.channel,
      thread,
      replyTo: turn.replyTo ?? thread,
      botId: turn.botId ?? "pi",
      group: null,
      title: null,
    };
  }

  private async deliverTurn(turn: Turn, content: string): Promise<void> {
    const loop = this.loopInfoFor(turn);
    const target = this.deliveryTargetFor(turn.state, loop);
    const delivery = this.deps.delivery.create({
      turnId: turn.id,
      target,
      content,
    });
    await this.deliverExisting(turn, delivery.id);
  }

  private async deliverExisting(turnPassed: Turn, deliveryId: string): Promise<void> {
    const delivery = this.deps.delivery.byId(deliveryId);
    if (!delivery) return;
    const outcome = await this.deps.delivery.deliver(deliveryId);
    const turn = this.fresh(turnPassed.id);
    if (!turn) return;
    const now = this.deps.now();
    if (!outcome.failed) {
      const quiet = Boolean(outcome.quiet);
      const deliveryAfter = this.deps.delivery.byId(deliveryId);
      const messageId =
        deliveryAfter?.state.parts.find((part) => part.kind !== "media" && part.messageId)
          ?.messageId ??
        deliveryAfter?.state.parts.find((part) => part.messageId)?.messageId ??
        null;
      const channel =
        deliveryAfter?.state.target.channel ??
        (messageId ? null : (deliveryAfter?.state.target.channel ?? null));
      if (quiet) turn.markQuiet(now);
      else turn.settleDelivery({ at: now });
      this.deps.store.save(turn);
      this.appendLog({
        event: quiet ? "answer-quiet" : "done",
        turn: turn.id,
        conversation: turn.state.conversationId,
        code: turn.state.errorCode ?? null,
        elapsedMs: turn.state.elapsedMs ?? null,
      });
      if (turn.state.conversationId != null)
        this.deps.conversations.setActiveTurn(turn.state.conversationId, null);
      await this.clearProgress(turn.state);
      if (turn.state.origin === "loop") {
        await this.deps.onRoundSettled?.(turn, {
          delivered: !quiet && Boolean(messageId),
          noop: quiet,
          messageId,
          channel,
        });
      }
      this.requestDrain();
      return;
    }
    const deliveryAfter = this.deps.delivery.byId(deliveryId) ?? delivery;
    const errorText = deliveryAfter.state.error ?? "reply-failed";
    const policy = this.deps.delivery.retryPolicy(deliveryAfter);
    const windowLeft = this.deps.delivery.retryWindowLeft(deliveryAfter);
    if (outcome.retryable && windowLeft > 0) {
      const retryAt = now + Math.min(policy.intervalMs, windowLeft);
      deliveryAfter.scheduleRetry(retryAt, errorText, now);
      this.deps.delivery.save(deliveryAfter);
      turn.resumeDelivery(now);
      turn.state.status = "retrying";
      turn.state.errorText = errorText;
      turn.state.retryAt = retryAt;
      turn.state.updatedAt = now;
      this.deps.store.save(turn);
      this.appendLog({
        event: "delivery-retry-scheduled",
        turn: turn.id,
        at: retryAt,
      });
      this.requestDrain();
      return;
    }
    deliveryAfter.markFailed(errorText, now);
    deliveryAfter.state.attempts += 1;
    this.deps.delivery.save(deliveryAfter);
    turn.markFailed({ at: now, errorCode: "E4001", errorText });
    this.deps.store.save(turn);
    this.appendLog({ event: "delivery-failed", code: "E4001", turn: turn.id, error: errorText });
    if (turn.state.conversationId != null)
      this.deps.conversations.setActiveTurn(turn.state.conversationId, null);
    await this.clearProgress(turn.state);
    await this.deps.delivery.announceUndelivered(deliveryAfter);
    if (turn.state.origin === "loop") {
      await this.deps.onRoundSettled?.(turn, {
        delivered: false,
        noop: false,
        messageId: null,
        channel: null,
      });
    }
    this.requestDrain();
  }

  private async finishTurnWithoutDelivery(turn: Turn): Promise<void> {
    const now = this.deps.now();
    if (
      turn.state.status === "running" ||
      turn.state.status === "answered" ||
      turn.state.status === "retrying"
    ) {
      turn.state.updatedAt = now;
      this.deps.store.save(turn);
    } else if (
      turn.state.status === "failed" ||
      turn.state.status === "cancelled" ||
      turn.state.status === "interrupted"
    ) {
      turn.state.updatedAt = now;
      this.deps.store.save(turn);
    }
    if (turn.state.conversationId != null) {
      this.deps.conversations.setActiveTurn(turn.state.conversationId, null);
    }
    await this.clearProgress(turn.state);
    if (turn.state.origin === "loop" && turn.state.loopRoundId != null) {
      const quiet =
        turn.state.status !== "failed" &&
        turn.state.status !== "cancelled" &&
        turn.state.status !== "interrupted";
      await this.deps.onRoundSettled?.(turn, {
        delivered: false,
        noop: quiet,
        messageId: null,
        channel: null,
      });
    }
    this.appendLog({
      event: "turn-finished",
      turn: turn.id,
      status: turn.state.status,
      code: turn.state.errorCode ?? null,
    });
    this.requestDrain();
  }

  async drain(): Promise<void> {
    const now = this.deps.now();
    const queued = this.deps.store.queued();
    let running = this.deps.store.runningCount() + this.running.size;
    for (const turn of queued) {
      if (isFinished(turn.state)) continue;
      if (turn.state.retryAt != null && turn.state.retryAt > now) continue;
      if (this.running.size + this.deps.store.runningCount() >= this.deps.maxWorkers) break;
      if (turn.state.conversationId != null) {
        const active = this.activeForConversation(turn.state.conversationId);
        if (active && active.id !== turn.id) continue;
      }
      if (turn.state.loopRoundId != null) {
        const active = this.activeForRound(turn.state.loopRoundId);
        if (active && active.id !== turn.id) continue;
      }
      if (turn.state.waitFor === "settled") {
        const entry = this.workers.get(this.workerKeyFor(turn.state));
        if (entry && !entry.worker.exited()) {
          const probed = await this.probeEntry(entry);
          if (probed.kind === "busy" || probed.pending > 0) continue;
          turn.state.waitFor = null;
        }
      }
      const live = this.fresh(turn.id);
      if (!live || live.state.status !== "queued") continue;
      live.start({ instanceId: this.deps.instanceId, startedAt: now, at: now });
      live.markRunningStart(now, now);
      this.deps.store.save(live);
      if (live.state.conversationId != null) {
        const conversation = this.deps.conversations.byId(live.state.conversationId);
        if (conversation && !conversation.agentSessionId && live.state.agentSessionId) {
          this.deps.conversations.adoptSession(conversation.id, live.state.agentSessionId);
        }
        this.deps.conversations.setActiveTurn(
          conversation?.id ?? live.state.conversationId,
          live.id,
        );
      }
      this.appendLog({
        event: "dispatch",
        turn: live.id,
        conversation: live.state.conversationId,
        origin: live.state.origin,
      });
      const promise = this.runTurnFlow(live.id).finally(() => {
        this.running.delete(live.id);
        this.requestDrain();
      });
      this.running.set(live.id, promise);
      running += 1;
      void running;
    }
  }

  async tick(nowMs: number = this.deps.now()): Promise<void> {
    await this.retryDueDeliveries(nowMs);
    await this.retryQueued(nowMs);
    await this.checkStalls(nowMs);
    await this.checkLoopHealth(nowMs);
    this.requestDrain();
  }

  private async retryQueued(nowMs: number): Promise<void> {
    for (const turn of this.deps.store.queued()) {
      if (turn.state.retryAt == null) continue;
      if (turn.state.retryAt > nowMs) continue;
      turn.state.retryAt = null;
      this.deps.store.save(turn);
    }
  }

  private async retryDueDeliveries(nowMs: number): Promise<void> {
    for (const turn of this.deps.store.retryingDue(nowMs)) {
      const delivery = this.deps.delivery.byTurn(turn.id);
      if (!delivery) continue;
      const live = this.fresh(turn.id);
      if (!live) continue;
      live.resumeDelivery(nowMs);
      this.deps.store.save(live);
      await this.deliverExisting(live, delivery.id);
    }
  }

  private async checkStalls(nowMs: number): Promise<void> {
    const limits = this.limits;
    const stallMs = limits.stallMs ?? 10 * 60_000;
    const toolStallMs = limits.toolStallMs ?? stallMs;
    const firstFrameMs = limits.firstFrameMs ?? 30 * 60_000;
    for (const turn of this.deps.store.list()) {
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
      this.deps.store.save(turn);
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
        await this.deps.notices.emit({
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

  private async checkLoopHealth(nowMs: number): Promise<void> {
    const limits = this.limits;
    const noticeMs = limits.loopNoticeMs ?? 45 * 60_000;
    const renoticeMs = limits.loopRenoticeMs ?? 2 * 3_600_000;
    const parkMs = limits.loopParkMs ?? 6 * 3_600_000;
    const maxNotices = limits.loopNoticeMax ?? 3;
    for (const turn of this.deps.store.list()) {
      if (turn.state.origin !== "loop" || turn.state.status !== "running") continue;
      const started = turn.state.lease?.startedAt ?? turn.state.startedAt ?? turn.state.createdAt;
      const elapsed = nowMs - started;
      if (!Number.isFinite(elapsed)) continue;
      if (parkMs > 0 && elapsed >= parkMs) {
        if (turn.state.loopParkedAt) continue;
        const lastAt = turn.state.activityAt ?? turn.state.lastActivityAt ?? started;
        const parkedMinutes = Math.max(0, Math.round((lastAt - started) / 60_000));
        turn.parkLoop(nowMs, parkedMinutes, Number.isFinite(lastAt) ? lastAt : started);
        this.deps.store.save(turn);
        this.appendLog({
          event: "loop-parked",
          turn: turn.id,
          loop: turn.state.loopId,
          minutes: parkedMinutes,
        });
        await this.interruptRunning(turn, "interrupted", "E5002");
        continue;
      }
      if (!(noticeMs > 0) || elapsed < noticeMs) continue;
      const count = turn.state.loopNoticeCount ?? 0;
      if (count >= maxNotices) continue;
      const lastAt = turn.state.loopNoticeAt;
      if (count > 0 && (lastAt == null || nowMs - lastAt < renoticeMs)) continue;
      turn.recordLoopNotice(nowMs, count + 1);
      this.deps.store.save(turn);
      this.appendLog({
        event: "loop-running-notice",
        turn: turn.id,
        loop: turn.state.loopId,
        elapsedMs: elapsed,
        count: turn.state.loopNoticeCount,
      });
      try {
        await this.deps.notices.emit({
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

  private scheduleIdleClose(entry: WorkerEntry): void {
    if (entry.idleTimer) this.deps.timers.clearTimeout(entry.idleTimer);
    const idleMs = this.limits.workerIdleMs ?? 24 * 3_600_000;
    entry.idleTimer = this.deps.timers.setTimeout(() => {
      if (entry.handler || entry.worker.exited()) return;
      void entry.worker.close().catch(() => {});
      this.dropWorkerEntry(entry.key);
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  private async interruptRunning(
    turn: Turn,
    status: "interrupted" | "cancelled",
    code?: string,
  ): Promise<void> {
    const live = this.fresh(turn.id);
    if (!live || isFinished(live.state)) return;
    const now = this.deps.now();
    if (status === "cancelled") live.cancel({ error: code ?? "cancelled", at: now });
    else live.interrupt({ at: now, scheduled: false, error: code });
    if (code) live.state.errorCode = code;
    this.deps.store.save(live);
    if (live.state.conversationId != null)
      this.deps.conversations.setActiveTurn(live.state.conversationId, null);
    const entry = this.workers.get(this.workerKeyFor(live.state));
    if (entry) {
      try {
        await entry.worker.abort?.();
      } catch (error) {
        log("warn", "abort", errorMessage(error));
      }
      this.dropWorkerEntry(entry.key);
    }
    await this.clearProgress(live.state);
    if (live.state.conversationId != null) {
      const queued = this.deps.store
        .queued()
        .filter(
          (candidate) =>
            candidate.state.conversationId === live.state.conversationId &&
            candidate.state.origin === "human" &&
            candidate.id !== live.id,
        );
      void queued;
    }
    if (live.state.origin === "loop" && live.state.loopRoundId != null) {
      await this.deps.onRoundSettled?.(live, {
        delivered: false,
        noop: false,
        messageId: null,
        channel: null,
      });
    }
  }

  async cancelTurn(input: { turn?: string | null }): Promise<{
    rejected?: string;
    turn?: string;
    outcome?: string;
  }> {
    const id = String(input.turn ?? "");
    const turn = this.deps.store.get(id);
    if (!turn) return { rejected: "unknown" };
    if (isFinished(turn.state)) return { rejected: "nothing-to-cancel", turn: turn.id };
    if (turn.state.status === "queued") {
      turn.cancel({ error: "cancelled", at: this.deps.now() });
      this.deps.store.save(turn);
      await this.clearProgress(turn.state);
      return { turn: turn.id, outcome: "cancelled" };
    }
    const scheduledLike = turn.state.origin === "schedule" || turn.state.origin === "wake";
    await this.interruptRunning(turn, scheduledLike ? "cancelled" : "interrupted");
    return { turn: turn.id, outcome: "cancelled" };
  }

  async restartTurn(input: { turn?: string | null; text?: string }): Promise<{
    rejected?: string;
    turn?: string;
    outcome?: string;
    next?: string;
  }> {
    const turn = this.deps.store.get(String(input.turn ?? ""));
    if (!turn) return { rejected: "unknown" };
    if (isFinished(turn.state) && !turn.state.loopParkedAt)
      return { rejected: "not-running", turn: turn.id };
    if (!isFinished(turn.state)) {
      const scheduledLike = turn.state.origin === "schedule" || turn.state.origin === "wake";
      await this.interruptRunning(turn, scheduledLike ? "cancelled" : "interrupted");
    }
    const base = this.fresh(turn.id) ?? turn;
    const text = [String(input.text ?? "").trim(), this.deps.prompts.restartPrompt()]
      .filter(Boolean)
      .join("\n\n");
    const loop = this.loopInfoFor(base);
    const next = this.create({
      origin: "stall_restart",
      conversationId: base.state.conversationId,
      loopId: base.state.loopId,
      loopRoundId: base.state.loopRoundId,
      promptText: text || base.state.promptText,
      botId: base.state.botId,
      channel: base.state.channel,
      thread: base.state.thread,
      replyTo: base.state.replyTo,
      rootText: base.state.rootText,
      dedupeId: `stall-restart-${this.deps.now()}`,
      auto: "stall-restart",
      authorId: base.state.authorId,
      authorType: base.state.authorType,
      authorUsername: base.state.authorUsername,
      attachments: base.state.attachments,
      status: "queued",
    });
    base.state.retriedBy = next.id;
    this.deps.store.save(base);
    void loop;
    this.appendLog({ event: "restart", turn: next.id, from: base.id });
    this.requestDrain();
    return { turn: turn.id, outcome: "restarted", next: next.id };
  }

  async redeliver(input: { turn?: string | null; conversation?: number | null }): Promise<{
    rejected?: string;
    turn?: string;
    outcome?: string;
  }> {
    let turn: Turn | null = input.turn ? this.deps.store.get(String(input.turn)) : null;
    if (!turn && input.conversation != null) {
      turn = this.deps.store.latestForConversation(Number(input.conversation));
    }
    if (!turn) return { rejected: "nothing-to-redeliver" };
    const delivery = this.deps.delivery.byTurn(turn.id);
    if (!delivery || !delivery.state.content)
      return { rejected: "nothing-to-redeliver", turn: turn.id };
    delivery.state.state = "pending";
    delivery.state.retryAt = null;
    delivery.state.error = null;
    delivery.state.failedAt = null;
    delivery.state.attempts = 0;
    delivery.state.updatedAt = this.deps.now();
    this.deps.delivery.save(delivery);
    turn.redeliver(this.deps.now());
    this.deps.store.save(turn);
    await this.deliverExisting(turn, delivery.id);
    const after = this.fresh(turn.id) ?? turn;
    if (after.state.status === "failed") return { rejected: "delivery-failed", turn: after.id };
    return {
      turn: after.id,
      outcome: after.state.status === "done" ? "delivered" : after.state.status,
    };
  }

  async stopSession(input: { channel: string; thread: string; botId: string }): Promise<void> {
    const conversation = this.deps.conversations.byThread(input.thread, input.botId);
    if (!conversation) return;
    const turns = this.deps.store
      .listNonFinished()
      .filter((turn) => turn.state.conversationId === conversation.id);
    for (const turn of turns) {
      if (turn.state.status === "queued") {
        turn.cancel({ error: "stopped", at: this.deps.now() });
        this.deps.store.save(turn);
        await this.clearProgress(turn.state);
      } else {
        await this.interruptRunning(turn, "interrupted");
      }
    }
  }

  async recover(): Promise<number> {
    let touched = 0;
    for (const turn of this.deps.store.listNonFinished()) {
      if (turn.state.instanceId === this.deps.instanceId) continue;
      if (turn.state.status === "queued") {
        touched += 1;
        continue;
      }
      if (turn.state.status === "running") {
        const lease = turn.state.lease;
        if (lease?.pid && this.deps.probeAlive && this.deps.probeAlive(lease.pid)) {
          if (lease.poolId) {
            log("warn", "orphan-pool", lease.poolId, lease.pid);
          } else if (this.deps.kill && !lease.startTicks) {
            try {
              this.deps.kill(lease.pid);
            } catch {}
          }
        }
        const now = this.deps.now();
        turn.state.status = "queued";
        turn.state.lease = null;
        turn.state.retryAt = null;
        turn.state.updatedAt = now;
        turn.state.auto = "boot-resume";
        this.deps.store.save(turn);
        touched += 1;
        continue;
      }
      if (turn.state.status === "answered") {
        const delivery = this.deps.delivery.byTurn(turn.id);
        if (delivery) {
          void this.deliverExisting(turn, delivery.id);
        } else {
          turn.markFailed({ at: this.deps.now(), errorCode: "E4002", errorText: "no-delivery" });
          this.deps.store.save(turn);
        }
        touched += 1;
        continue;
      }
      if (turn.state.status === "retrying") {
        const delivery = this.deps.delivery.byTurn(turn.id);
        if (delivery) void this.deliverExisting(turn, delivery.id);
        touched += 1;
      }
    }
    return touched;
  }

  async shutdown(): Promise<void> {
    for (const entry of this.workers.values()) {
      if (entry.idleTimer) this.deps.timers.clearTimeout(entry.idleTimer);
      try {
        await entry.worker.close();
      } catch {}
      try {
        entry.offEvent();
      } catch {}
    }
    this.workers.clear();
  }

  busyCounts(): { running: number; queued: number; active: number } {
    let running = 0;
    let queued = 0;
    for (const turn of this.deps.store.listNonFinished()) {
      if (turn.state.status === "running") running += 1;
      else if (turn.state.status === "queued") queued += 1;
      else running += 1;
    }
    return { running, queued, active: running + queued };
  }

  finishedSince(atMs: number): number {
    return this.deps.store
      .list()
      .filter((turn) => isFinished(turn.state) && turn.state.updatedAt >= atMs).length;
  }

  busyCountsWithin(settleMs: number) {
    const counts = this.busyCounts();
    return { ...counts, fresh: this.finishedSince(this.deps.now() - settleMs) };
  }

  isBusyForConversation(conversationId: number): boolean {
    return Boolean(this.activeForConversation(conversationId));
  }

  dropQueued(conversationId: number): string[] {
    const dropped: string[] = [];
    for (const turn of this.deps.store.queued()) {
      if (turn.state.conversationId !== conversationId) continue;
      turn.cancel({ error: "stopped", at: this.deps.now() });
      this.deps.store.save(turn);
      dropped.push(turn.id);
    }
    return dropped;
  }

  async replyNow(turnId: string, text: string): Promise<string | null> {
    const turn = this.deps.store.get(turnId);
    if (!turn) return null;
    const delivery = this.deps.delivery.byTurn(turn.id);
    if (!delivery) {
      const target = this.deliveryTargetFor(turn.state, this.loopInfoFor(turn));
      const created = this.deps.delivery.create({ turnId: turn.id, target, content: text });
      return this.deps.delivery.replyNow(created, text);
    }
    return this.deps.delivery.replyNow(delivery, text);
  }

  replyToTurn = async (turn: Turn | null, text: string): Promise<boolean> => {
    if (!turn) return false;
    const delivered = await this.replyNow(turn.id, text);
    return Boolean(delivered);
  };

  replyText(code: string): string {
    return replyText(code, this.deps.now());
  }

  noticePrompt(code: string): string {
    return messageText(code, this.deps.now());
  }
}
