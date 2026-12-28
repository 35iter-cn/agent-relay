import { parseAt } from "../../domain/shared/time.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type {
  ConversationRepositoryPort,
  LoopRepositoryPort,
  PromptRepositoryPort,
} from "../contracts/persistence.ts";
import type {
  AcceptJobFn,
  BoolCallback,
  ConversationStore,
  JobCallback,
  JobRecord,
  JobStore,
  KeyBusy,
  NoticeRepositoryPort,
  SeenStore,
  TurnInbound,
} from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { TurnEvent } from "../../domain/jobs/turn-machine.ts";
import { log } from "../shared/log.ts";
import type { RelayConfig } from "../contracts/config.ts";
import { kindOf } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { Thread } from "../../domain/threads/entity.ts";
import type { JobKind } from "../../domain/jobs/types.ts";
import { messageText } from "../../domain/replies.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { utf8Bytes } from "../../domain/shared/bytes.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { ScheduleSupport } from "./schedule-support.ts";

const RUNAWAY_PER_HOUR = 12;
const PROMPT_MAX_BYTES = 8 * 1024;
const DEFAULT_GRACE_MS = 6 * 3_600_000;

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface SchedulerDepsClock {
  now: () => number;
  isoNow: () => string;
}

export interface SchedulerDepsStores {
  jobs: JobStore;
  convs: ConversationStore;
  seen: SeenStore;
  noticeRepo: NoticeRepositoryPort;
  conversations: ConversationRepositoryPort;
  loops: LoopRepositoryPort;
  support: ScheduleSupport;
}

export interface SchedulerDepsFns {
  acceptJob: AcceptJobFn;
  route: (job: JobRecord, event: TurnEvent) => Promise<void>;
  keyIsBusy: KeyBusy;
  steerIntoRunning: (inbound: TurnInbound, kind: JobKind) => Promise<{ job: string } | null>;

  selfChain: () => string | undefined;
}

export interface SchedulerDepsPlatform {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  config: RelayConfig;
  notices: NoticePort;
  prompts: PromptRepositoryPort;
  sessionBound: BoolCallback;
}

export interface SchedulerDeps {
  clock: SchedulerDepsClock;
  stores: SchedulerDepsStores;
  fns: SchedulerDepsFns;
  platform: SchedulerDepsPlatform;
}

// A scheduled job carries a round key. At fire time that key says where the round
// belongs: the same conversation when it is that conversation's own session, otherwise
// the thread whose last message the round posted (a loop round posts a notice).
interface ScheduledTarget {
  error?: string;
  round?: boolean;
  key?: string;
  session?: string;
  channel?: string | null;
  thread?: string | null;
}

interface ScheduleInput {
  key?: string | null;
  name?: string;
  prompt?: string;
  dueAt?: string | null;
  join?: boolean;
  graceMs?: number;
  targetRoundId?: number | null;
  conversationId?: number | null;
}

export class ScheduleRuntime {
  private route;
  private keyIsBusy;
  private steerIntoRunning;
  private conversations;
  private loopsPort;
  private prompts;
  private selfChain;
  private adapter;
  private notices;
  private appendLog;
  private isoNow;
  private now;
  private config;
  private sessionBound;
  private botIdOfJob;
  private jobs;
  private convs;
  private seen;
  private noticeRepo;
  private support;
  pruneSeen;
  isScheduled;
  scheduledBrief;
  scheduledFields;
  isScheduledLike;
  constructor(deps: SchedulerDeps) {
    this.route = deps.fns.route;
    this.keyIsBusy = deps.fns.keyIsBusy;
    this.steerIntoRunning = deps.fns.steerIntoRunning;
    this.conversations = deps.stores.conversations;
    this.loopsPort = deps.stores.loops;
    this.prompts = deps.platform.prompts;
    this.selfChain = deps.fns.selfChain;
    this.adapter = deps.platform.adapter;
    this.notices = deps.platform.notices;
    this.appendLog = deps.platform.appendLog;
    this.isoNow = deps.clock.isoNow;
    this.now = deps.clock.now;
    this.config = deps.platform.config;
    this.sessionBound = deps.platform.sessionBound;
    this.botIdOfJob = deps.platform.botIdOfJob;
    this.jobs = deps.stores.jobs;
    this.convs = deps.stores.convs;
    this.seen = deps.stores.seen;
    this.noticeRepo = deps.stores.noticeRepo;
    this.support = deps.stores.support;
    const supportTools = this.support;
    this.pruneSeen = supportTools.pruneSeen;
    this.isScheduled = supportTools.isScheduled;
    this.scheduledBrief = supportTools.scheduledBrief;
    this.scheduledFields = supportTools.scheduledFields;
    this.isScheduledLike = supportTools.isScheduledLike;
  }
  migrateScheduledPrompts = () => {
    let moved = 0;
    for (const job of this.jobs.list()) {
      if (job.status !== "scheduled") continue;
      const inbound = job.inbound ?? {};
      if (inbound.promptFile) continue;
      const raw = String(inbound.name ?? inbound.dedupeId ?? "");
      if (!raw) continue;
      let name = raw
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, "-")
        .replace(/^-+/, "");
      if (!name) continue;
      if (name.length > 64) name = name.slice(0, 64);
      if (!NAME_PATTERN.test(name)) continue;
      if (
        name !== raw &&
        (this.seen.has(name) || this.prompts.promptFileExists(this.promptPathFor(name)))
      ) {
        const base = name.slice(0, 60);
        let seq = 2;
        while (
          this.seen.has(`${base}-${seq}`) ||
          this.prompts.promptFileExists(this.promptPathFor(`${base}-${seq}`))
        )
          seq += 1;
        name = `${base}-${seq}`;
      }
      try {
        if (!this.prompts.promptFileExists(this.promptPathFor(name)))
          this.writePromptFile(name, String(inbound.text ?? ""));
        new Job(job).bindPrompt({ name, promptFile: this.promptPathFor(name) });
        this.jobs.save(job);
        moved += 1;
      } catch (error) {
        log("warn", "prompt-migrate", job.id, errorMessage(error));
      }
    }
    if (moved) log("info", "prompt-migrate", `${moved} scheduled jobs`);
  };
  promptPathFor = (name: string): string => {
    return this.prompts.jobPromptPath(this.config.userPromptsDir, name);
  };
  writePromptFile = (name: string, prompt: string): string => {
    return this.prompts.writeJobPromptFile(this.config.userPromptsDir, name, prompt);
  };
  recentlyScheduled = (key: string): number => {
    const since = this.now() - 3_600_000;
    return this.jobs
      .list()
      .filter(
        (job) =>
          job.key === key &&
          kindOf(job) !== "conversation" &&
          (parseAt(job.createdAt) ?? Number.NEGATIVE_INFINITY) > since,
      ).length;
  };
  callerChain = () => {
    const inside = this.selfChain();
    return { inside: inside !== undefined, depth: Number(inside ?? 0) + 1 };
  };
  scheduledTarget = (job: JobRecord): ScheduledTarget => {
    const entry = this.convs.get(job.key);
    const botId = job.inbound?.botId;
    if (job.targetRoundId != null) {
      return {
        round: true,
        key: job.key,
        session: entry?.session ?? this.adapter.sessionFor(job.key, botId),
        channel: entry?.channel ?? null,
        thread: entry?.messageId ?? null,
      };
    }
    // The key maps to the very session the state recorded: this round continues that
    // conversation. A loop round's key maps elsewhere, so it opens its own thread.
    const sameSession =
      entry &&
      (job.key === entry.session || this.adapter.sessionFor(job.key, botId) === entry.session);
    if (sameSession) {
      if (!this.sessionBound(entry)) return { error: "E4003" };
      return {
        key: job.key,
        session: entry.session,
        channel: entry.channel ?? null,
        thread:
          this.adapter.resolveThread(job.key) ?? entry.messageId ?? job.inbound?.replyTo ?? null,
      };
    }
    // Any other round key (a loop round) has no conversation to continue: it belongs to
    // the thread its own last message opened, and that thread gets a fresh session.
    const noticeId = /^notice-(.+)$/.exec(String(job.key ?? ""))?.[1];
    const thread =
      entry?.messageId ??
      (noticeId ? this.noticeRepo.get(noticeId)?.messageId : null) ??
      job.inbound?.replyTo ??
      this.adapter.resolveThread(job.key) ??
      null;
    if (!thread) return { error: "E4002" };
    const key = this.adapter.sessionFor(thread, botId);
    return {
      key,
      session: this.adapter.sessionFor(key, botId),
      channel: entry?.channel ?? null,
      thread,
    };
  };
  failScheduledRound = async (job: JobRecord, code: string) => {
    new Job(job).fail({ error: code, code, at: this.isoNow() });
    this.jobs.save(job);
    this.appendLog({ event: "scheduled-failed", code, job: job.id, key: job.key });
    try {
      const at = this.now();
      await this.notices.emit({
        head: messageText(code, at),
        group: SYSTEM_GROUP,
        channel: job.inbound?.channel ?? null,
        botId: this.botIdOfJob(job),
        at,
      });
    } catch (error) {
      log("warn", "scheduled-failed-notice", errorMessage(error));
    }
    return "failed";
  };
  // Where a due job goes once it is due: resolve the target, merge a --join wake into a
  // running turn when it can, or queue it behind whatever is running on its key.
  fireDueJob = async (job: JobRecord): Promise<string> => {
    // A --join wake goes into the turn that is already running on the key it was
    // scheduled from; only a wake that finds nothing running resolves its target.
    if (job.kind === "wake") {
      const dueAtMs = parseAt(job.dueAt);
      const lateMs = dueAtMs == null ? null : this.now() - dueAtMs;
      const steered = await this.steerIntoRunning(
        {
          ...job.inbound,
          key: job.key,
          kind: "wake",
          dueAt: job.dueAt,
          lateMs,
        },
        "wake",
      );
      if (steered) {
        new Job(job).markDelivered({ at: this.isoNow(), answer: null });
        new Job(job).mergeInto(steered.job);
        this.jobs.save(job);
        this.appendLog({ event: "job-merged", job: job.id, key: job.key, into: steered.job });
        return "merged";
      }
    }
    if (job.kind === "scheduled" || job.kind === "wake") {
      const target = this.scheduledTarget(job);
      if (target.error) return this.failScheduledRound(job, target.error);
      const nextKey = target.key ?? job.key;
      const nextSession = target.session ?? job.session;
      new Job(job).bindTarget({
        key: nextKey,
        session: nextSession,
        inbound: {
          ...job.inbound,
          key: nextKey,
          session: nextSession,
          channel:
            (target.round ? target.channel : (target.channel ?? job.inbound?.channel)) ?? null,
          replyTo: target.thread ?? null,
        },
      });
      this.jobs.save(job);
    }
    if (this.keyIsBusy(job.key, job)) {
      if (!job.waitLoggedAt) {
        new Job(job).markWaiting(this.isoNow());
        this.jobs.save(job);
        this.appendLog({
          event: "job-waiting-key",
          job: job.id,
          key: job.key,
          lateMs: this.now() - (parseAt(job.dueAt) ?? Number.NaN),
        });
      }
      return "waiting";
    }
    new Job(job).queueScheduled({
      at: this.isoNow(),
      lateMs: this.now() - (parseAt(job.dueAt) ?? Number.NaN),
    });
    this.jobs.save(job);
    this.appendLog({
      event: "job-due",
      job: job.id,
      key: job.key,
      lateMs: job.lateMs,
      chain: job.chain,
    });
    return "queued";
  };
  scheduleJob = async ({
    key,
    name,
    prompt,
    dueAt,
    join = false,
    graceMs = DEFAULT_GRACE_MS,
    targetRoundId = null,
    conversationId = null,
  }: ScheduleInput = {}) => {
    const scheduleName = String(name ?? "");
    if (!NAME_PATTERN.test(scheduleName)) return { rejected: "name-invalid" };
    let scheduleKey = String(key ?? "");
    if (conversationId != null) {
      const conv = this.conversations.conversationById(conversationId);
      const threadTs = conv ? this.conversations.threadTsForConversation(conv.thread_id) : null;
      if (!conv || !threadTs) return { rejected: "unknown-conversation" };
      scheduleKey = `slack-${String(threadTs).replaceAll(".", "")}-${conv.bot_id}`;
    } else if (targetRoundId != null) {
      const round = this.loopsPort.roundById(targetRoundId);
      if (!round) return { rejected: "unknown-round" };
      scheduleKey = `${round.loop_id}-r${round.round}`;
    } else if (!scheduleKey || !this.convs.get(scheduleKey)) return { rejected: "unknown-key" };
    const body = String(prompt ?? "").trim();
    if (!body) return { rejected: "empty-prompt" };
    if (utf8Bytes(body) > PROMPT_MAX_BYTES) return { rejected: "too-long" };
    if (
      this.seen.has(scheduleName) ||
      this.prompts.promptFileExists(this.promptPathFor(scheduleName))
    )
      return { rejected: "name-taken" };
    if (this.recentlyScheduled(scheduleKey) >= RUNAWAY_PER_HOUR) return { rejected: "runaway" };
    const parsed = parseAt(dueAt);
    const at = parsed ?? this.now();
    const context = this.adapter.selfContext(scheduleKey);
    let promptFile;
    try {
      promptFile = this.writePromptFile(scheduleName, body);
    } catch (error) {
      log("warn", "prompt-write", errorMessage(error));
      return { rejected: "write-failed" };
    }
    const inbound: TurnInbound = {
      key: scheduleKey,
      session: this.adapter.sessionFor(scheduleKey),
      dedupeId: scheduleName,
      name: scheduleName,
      promptFile,
      text: body,
      rootText: this.convs.get(scheduleKey)?.rootText ?? body,
      authorId: "self",
      messageId: null,
      ...context,
    };

    const caller = this.callerChain();
    // A --join wake that fires now goes straight into the turn already running on this
    // key; nothing is created when it lands.
    if (at <= this.now() && join) {
      const steered = await this.steerIntoRunning(
        { ...inbound, key: scheduleKey, kind: "wake", dueAt: isoAt(at), lateMs: 0 },
        "wake",
      );
      if (steered) return steered;
    }
    const created = this.jobs.build(inbound, this.isoNow, {
      kind: join ? "wake" : "scheduled",
      targetRoundId: targetRoundId ?? null,
      conversationId: conversationId != null ? Number(conversationId) : null,
      chain: caller.depth,
      dueAt: isoAt(at),
      expiresAt: isoAt(at + graceMs),
      status: "scheduled",
    });
    const job = this.jobs.add(created);
    const entry = this.convs.get(scheduleKey);
    if (entry && !entry.rootText) {
      new Thread(entry).touch({ rootText: job.inbound.rootText });
      this.convs.save(entry);
    }
    this.pruneSeen();
    this.appendLog({
      event: "job-scheduled",
      job: job.id,
      key: scheduleKey,
      due: job.dueAt,
      chain: job.chain,
    });
    if (at <= this.now()) {
      await this.fireDueJob(job);
      await this.route(job, { type: "start-now" });
    }
    return { job: job.id };
  };
  findJobByName = (name: string) => {
    const id = this.seen.get(name);
    if (id) {
      const job = this.jobs.get(id);
      if (job) return job;
    }
    return this.jobs.findByName(name);
  };
  cancelScheduled = ({ name }: { name?: string } = {}) => {
    const job = this.findJobByName(String(name ?? ""));
    if (!job) return { rejected: "unknown" };
    if (job.status !== "scheduled") return { rejected: "already-started", job: job.id };
    new Job(job).cancel({ error: "cancelled", at: this.isoNow() });
    this.jobs.save(job);
    this.appendLog({ event: "job-cancelled", job: job.id, key: job.key, name });
    return { job: job.id };
  };
  startDueJobs = async () => {
    let touched = 0;
    for (const job of this.jobs.list()) {
      if (job.status !== "scheduled") continue;
      const due = parseAt(job.dueAt);
      if (due == null || due > this.now()) continue;
      if ((parseAt(job.expiresAt) ?? Number.POSITIVE_INFINITY) < this.now()) {
        new Job(job).cancel({ error: "expired", at: this.isoNow() });
        this.jobs.save(job);
        this.appendLog({ event: "job-expired", job: job.id, key: job.key, due: job.dueAt });
        touched += 1;
        continue;
      }
      const outcome = await this.fireDueJob(job);
      if (outcome !== "waiting") touched += 1;
    }
    const queued = this.jobs.list().find((job) => job.status === "queued");
    if (queued) await this.route(queued, { type: "start-now" });
    return touched;
  };
}
