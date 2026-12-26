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
import type { Log, RelayConfig } from "../contracts/config.ts";
import { kindOf } from "../../domain/jobs/model.ts";
import type { JobKind } from "../../domain/jobs/types.ts";
import { messageText } from "../../domain/replies.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const RUNAWAY_PER_HOUR = 12;
const PROMPT_MAX_BYTES = 8 * 1024;
const DEFAULT_GRACE_MS = 6 * 3_600_000;

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface SchedulerDeps {
  acceptJob: AcceptJobFn;
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  config: RelayConfig;
  convs: ConversationStore;
  drainInbox: () => void;
  isoNow: () => string;
  jobs: JobStore;
  keyIsBusy: KeyBusy;
  log: Log;
  noticeRepo: NoticeRepositoryPort;
  notices: NoticePort;
  now: () => number;
  seen: SeenStore;
  conversations: ConversationRepositoryPort;
  loops: LoopRepositoryPort;
  prompts: PromptRepositoryPort;
  selfChain: () => string | undefined;
  sessionBound: BoolCallback;
  steerIntoRunning: (inbound: TurnInbound, kind: JobKind) => Promise<{ job: string } | null>;
}

function createSchedulerImpl(deps: SchedulerDeps) {
  const { drainInbox, keyIsBusy, steerIntoRunning } = deps;
  const {
    conversations,
    loops: loopsPort,
    prompts,
    selfChain,
    adapter,
    notices,
    log,
    appendLog,
    isoNow,
    now,
    config,
    sessionBound,
    botIdOfJob,
    jobs,
    convs,
    seen,
    noticeRepo,
  } = deps;

  function migrateScheduledPrompts() {
    let moved = 0;
    for (const job of jobs.list()) {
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
      if (name !== raw && (seen.has(name) || prompts.promptFileExists(promptPathFor(name)))) {
        const base = name.slice(0, 60);
        let seq = 2;
        while (
          seen.has(`${base}-${seq}`) ||
          prompts.promptFileExists(promptPathFor(`${base}-${seq}`))
        )
          seq += 1;
        name = `${base}-${seq}`;
      }
      try {
        if (!prompts.promptFileExists(promptPathFor(name)))
          writePromptFile(name, String(inbound.text ?? ""));
        inbound.name = name;
        inbound.promptFile = promptPathFor(name);
        jobs.save(job);
        moved += 1;
      } catch (error) {
        log("warn", "prompt-migrate", job.id, errorMessage(error));
      }
    }
    if (moved) log("info", "prompt-migrate", `${moved} scheduled jobs`);
  }

  function pruneSeen() {
    seen.prune();
  }

  function isScheduled(job: JobRecord): boolean {
    return kindOf(job) === "scheduled";
  }

  function scheduledBrief(job: JobRecord): string {
    const file = String(job.inbound?.promptFile ?? "").trim();
    if (file) {
      try {
        const text = prompts.readPromptText(file);
        if (text) return text;
      } catch {}
    }
    return String(job.inbound?.text ?? "").trim();
  }

  function scheduledFields(job: JobRecord): Record<string, string> {
    return {
      task_kind: kindOf(job),
      schedule_name: String(job.inbound?.name ?? "").trim(),
      schedule_at: String(job.dueAt ?? "").trim(),
      schedule_late_seconds:
        Number(job.lateMs) > 0 ? String(Math.round(Number(job.lateMs) / 1000)) : "",
    };
  }

  function isScheduledLike(job: JobRecord): boolean {
    return isScheduled(job) || kindOf(job) === "wake";
  }

  function promptPathFor(name: string): string {
    return prompts.jobPromptPath(config.userPromptsDir, name);
  }

  function writePromptFile(name: string, prompt: string): string {
    return prompts.writeJobPromptFile(config.userPromptsDir, name, prompt);
  }

  function recentlyScheduled(key: string): number {
    const since = now() - 3_600_000;
    return jobs
      .list()
      .filter(
        (job) =>
          job.key === key &&
          kindOf(job) !== "conversation" &&
          Date.parse(job.createdAt ?? "") > since,
      ).length;
  }

  function callerChain() {
    const inside = selfChain();
    return { inside: inside !== undefined, depth: Number(inside ?? 0) + 1 };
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

  function scheduledTarget(job: JobRecord): ScheduledTarget {
    const entry = convs.get(job.key);
    const botId = job.inbound?.botId;
    if (job.targetRoundId != null) {
      return {
        round: true,
        key: job.key,
        session: entry?.session ?? adapter.sessionFor(job.key, botId),
        channel: entry?.channel ?? null,
        thread: entry?.messageId ?? null,
      };
    }
    // The key maps to the very session the state recorded: this round continues that
    // conversation. A loop round's key maps elsewhere, so it opens its own thread.
    const sameSession =
      entry && (job.key === entry.session || adapter.sessionFor(job.key, botId) === entry.session);
    if (sameSession) {
      if (!sessionBound(entry)) return { error: "E4003" };
      return {
        key: job.key,
        session: entry.session,
        channel: entry.channel ?? null,
        thread: adapter.resolveThread(job.key) ?? entry.messageId ?? job.inbound?.replyTo ?? null,
      };
    }
    // Any other round key (a loop round) has no conversation to continue: it belongs to
    // the thread its own last message opened, and that thread gets a fresh session.
    const noticeId = /^notice-(.+)$/.exec(String(job.key ?? ""))?.[1];
    const thread =
      entry?.messageId ??
      (noticeId ? noticeRepo.get(noticeId)?.messageId : null) ??
      job.inbound?.replyTo ??
      adapter.resolveThread(job.key) ??
      null;
    if (!thread) return { error: "E4002" };
    const key = adapter.sessionFor(thread, botId);
    return {
      key,
      session: adapter.sessionFor(key, botId),
      channel: entry?.channel ?? null,
      thread,
    };
  }

  async function failScheduledRound(job: JobRecord, code: string) {
    job.status = "failed";
    job.code = code;
    job.error = code;
    job.updatedAt = isoNow();
    jobs.save(job);
    appendLog({ event: "scheduled-failed", code, job: job.id, key: job.key });
    try {
      const at = now();
      await notices.emit({
        head: messageText(code, at),
        group: SYSTEM_GROUP,
        channel: job.inbound?.channel ?? null,
        botId: botIdOfJob(job),
        at,
      });
    } catch (error) {
      log("warn", "scheduled-failed-notice", errorMessage(error));
    }
    return "failed";
  }

  // Where a due job goes once it is due: resolve the target, merge a --join wake into a
  // running turn when it can, or queue it behind whatever is running on its key.
  async function fireDueJob(job: JobRecord): Promise<string> {
    // A --join wake goes into the turn that is already running on the key it was
    // scheduled from; only a wake that finds nothing running resolves its target.
    if (job.kind === "wake") {
      const steered = await steerIntoRunning(
        { ...job.inbound, key: job.key, kind: "wake" },
        "wake",
      );
      if (steered) {
        job.status = "done";
        job.answer = null;
        job.mergedInto = steered.job;
        job.updatedAt = isoNow();
        jobs.save(job);
        appendLog({ event: "job-merged", job: job.id, key: job.key, into: steered.job });
        return "merged";
      }
    }
    if (job.kind === "scheduled" || job.kind === "wake") {
      const target = scheduledTarget(job);
      if (target.error) return failScheduledRound(job, target.error);
      job.key = target.key ?? job.key;
      job.session = target.session ?? job.session;
      job.inbound = {
        ...job.inbound,
        key: target.key ?? job.key,
        session: target.session ?? job.session,
        channel: (target.round ? target.channel : (target.channel ?? job.inbound?.channel)) ?? null,
        replyTo: target.thread ?? null,
      };
      jobs.save(job);
    }
    if (keyIsBusy(job.key, job)) {
      if (!job.waitLoggedAt) {
        job.waitLoggedAt = isoNow();
        jobs.save(job);
        appendLog({
          event: "job-waiting-key",
          job: job.id,
          key: job.key,
          lateMs: now() - Date.parse(job.dueAt ?? ""),
        });
      }
      return "waiting";
    }
    job.status = "queued";
    job.lateMs = now() - Date.parse(job.dueAt ?? "");
    job.waitLoggedAt = undefined;
    job.updatedAt = isoNow();
    jobs.save(job);
    appendLog({
      event: "job-due",
      job: job.id,
      key: job.key,
      lateMs: job.lateMs,
      chain: job.chain,
    });
    return "queued";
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

  async function scheduleJob({
    key,
    name,
    prompt,
    dueAt,
    join = false,
    graceMs = DEFAULT_GRACE_MS,
    targetRoundId = null,
    conversationId = null,
  }: ScheduleInput = {}) {
    const scheduleName = String(name ?? "");
    if (!NAME_PATTERN.test(scheduleName)) return { rejected: "name-invalid" };
    let scheduleKey = String(key ?? "");
    if (conversationId != null) {
      const conv = conversations.conversationById(conversationId);
      const threadTs = conv ? conversations.threadTsForConversation(conv.thread_id) : null;
      if (!conv || !threadTs) return { rejected: "unknown-conversation" };
      scheduleKey = `slack-${String(threadTs).replaceAll(".", "")}-${conv.bot_id}`;
    } else if (targetRoundId != null) {
      const round = loopsPort.roundById(targetRoundId);
      if (!round) return { rejected: "unknown-round" };
      scheduleKey = `${round.loop_id}-r${round.round}`;
    } else if (!scheduleKey || !convs.get(scheduleKey)) return { rejected: "unknown-key" };
    const body = String(prompt ?? "").trim();
    if (!body) return { rejected: "empty-prompt" };
    if (Buffer.byteLength(body) > PROMPT_MAX_BYTES) return { rejected: "too-long" };
    if (seen.has(scheduleName) || prompts.promptFileExists(promptPathFor(scheduleName)))
      return { rejected: "name-taken" };
    if (recentlyScheduled(scheduleKey) >= RUNAWAY_PER_HOUR) return { rejected: "runaway" };
    const parsed = Date.parse(dueAt ?? "");
    const at = Number.isFinite(parsed) ? parsed : now();
    const context = adapter.selfContext(scheduleKey);
    let promptFile;
    try {
      promptFile = writePromptFile(scheduleName, body);
    } catch (error) {
      log("warn", "prompt-write", errorMessage(error));
      return { rejected: "write-failed" };
    }
    const inbound: TurnInbound = {
      key: scheduleKey,
      session: adapter.sessionFor(scheduleKey),
      dedupeId: scheduleName,
      name: scheduleName,
      promptFile,
      text: body,
      rootText: convs.get(scheduleKey)?.rootText ?? body,
      authorId: "self",
      messageId: null,
      ...context,
    };

    const caller = callerChain();
    // A --join wake that fires now goes straight into the turn already running on this
    // key; nothing is created when it lands.
    if (at <= now() && join) {
      const steered = await steerIntoRunning(
        { ...inbound, key: scheduleKey, kind: "wake" },
        "wake",
      );
      if (steered) return steered;
    }
    const created = jobs.build(inbound, isoNow, {
      kind: join ? "wake" : "scheduled",
      targetRoundId: targetRoundId ?? null,
      conversationId: conversationId != null ? Number(conversationId) : null,
      chain: caller.depth,
      dueAt: isoAt(at),
      expiresAt: isoAt(at + graceMs),
      status: "scheduled",
    });
    const job = jobs.add(created);
    const entry = convs.get(scheduleKey);
    if (entry && !entry.rootText) {
      entry.rootText = job.inbound.rootText;
      convs.save(entry);
    }
    pruneSeen();
    appendLog({
      event: "job-scheduled",
      job: job.id,
      key: scheduleKey,
      due: job.dueAt,
      chain: job.chain,
    });
    if (at <= now()) {
      await fireDueJob(job);
      drainInbox();
    }
    return { job: job.id };
  }

  function findJobByName(name: string) {
    const id = seen.get(name);
    if (id) {
      const job = jobs.get(id);
      if (job) return job;
    }
    return jobs.findByName(name);
  }

  function cancelScheduled({ name }: { name?: string } = {}) {
    const job = findJobByName(String(name ?? ""));
    if (!job) return { rejected: "unknown" };
    if (job.status !== "scheduled") return { rejected: "already-started", job: job.id };
    job.status = "cancelled";
    job.error = "cancelled";
    job.updatedAt = isoNow();
    jobs.save(job);
    appendLog({ event: "job-cancelled", job: job.id, key: job.key, name });
    return { job: job.id };
  }

  async function startDueJobs() {
    let touched = 0;
    for (const job of jobs.list()) {
      if (job.status !== "scheduled") continue;
      const due = Date.parse(job.dueAt ?? "");
      if (!Number.isFinite(due) || due > now()) continue;
      if (Date.parse(job.expiresAt ?? "") < now()) {
        job.status = "cancelled";
        job.error = "expired";
        job.updatedAt = isoNow();
        jobs.save(job);
        appendLog({ event: "job-expired", job: job.id, key: job.key, due: job.dueAt });
        touched += 1;
        continue;
      }
      const outcome = await fireDueJob(job);
      if (outcome !== "waiting") touched += 1;
    }
    drainInbox();
    return touched;
  }

  return {
    migrateScheduledPrompts,
    pruneSeen,
    isScheduled,
    scheduledBrief,
    scheduledFields,
    isScheduledLike,
    promptPathFor,
    writePromptFile,
    recentlyScheduled,
    callerChain,
    scheduledTarget,
    failScheduledRound,
    fireDueJob,
    scheduleJob,
    findJobByName,
    cancelScheduled,
    startDueJobs,
    NAME_PATTERN,
  };
}

export class ScheduleRuntime {
  private readonly impl: ReturnType<typeof createSchedulerImpl>;
  constructor(deps: SchedulerDeps) {
    this.impl = createSchedulerImpl(deps);
  }
  migrateScheduledPrompts = (
    ...args: Parameters<ReturnType<typeof createSchedulerImpl>["migrateScheduledPrompts"]>
  ) => this.impl.migrateScheduledPrompts(...args);
  pruneSeen = (...args: Parameters<ReturnType<typeof createSchedulerImpl>["pruneSeen"]>) =>
    this.impl.pruneSeen(...args);
  isScheduled = (...args: Parameters<ReturnType<typeof createSchedulerImpl>["isScheduled"]>) =>
    this.impl.isScheduled(...args);
  scheduledBrief = (
    ...args: Parameters<ReturnType<typeof createSchedulerImpl>["scheduledBrief"]>
  ) => this.impl.scheduledBrief(...args);
  scheduledFields = (
    ...args: Parameters<ReturnType<typeof createSchedulerImpl>["scheduledFields"]>
  ) => this.impl.scheduledFields(...args);
  isScheduledLike = (
    ...args: Parameters<ReturnType<typeof createSchedulerImpl>["isScheduledLike"]>
  ) => this.impl.isScheduledLike(...args);
  promptPathFor = (...args: Parameters<ReturnType<typeof createSchedulerImpl>["promptPathFor"]>) =>
    this.impl.promptPathFor(...args);
  writePromptFile = (
    ...args: Parameters<ReturnType<typeof createSchedulerImpl>["writePromptFile"]>
  ) => this.impl.writePromptFile(...args);
  recentlyScheduled = (
    ...args: Parameters<ReturnType<typeof createSchedulerImpl>["recentlyScheduled"]>
  ) => this.impl.recentlyScheduled(...args);
  callerChain = (...args: Parameters<ReturnType<typeof createSchedulerImpl>["callerChain"]>) =>
    this.impl.callerChain(...args);
  scheduledTarget = (
    ...args: Parameters<ReturnType<typeof createSchedulerImpl>["scheduledTarget"]>
  ) => this.impl.scheduledTarget(...args);
  failScheduledRound = (
    ...args: Parameters<ReturnType<typeof createSchedulerImpl>["failScheduledRound"]>
  ) => this.impl.failScheduledRound(...args);
  fireDueJob = (...args: Parameters<ReturnType<typeof createSchedulerImpl>["fireDueJob"]>) =>
    this.impl.fireDueJob(...args);
  scheduleJob = (...args: Parameters<ReturnType<typeof createSchedulerImpl>["scheduleJob"]>) =>
    this.impl.scheduleJob(...args);
  findJobByName = (...args: Parameters<ReturnType<typeof createSchedulerImpl>["findJobByName"]>) =>
    this.impl.findJobByName(...args);
  cancelScheduled = (
    ...args: Parameters<ReturnType<typeof createSchedulerImpl>["cancelScheduled"]>
  ) => this.impl.cancelScheduled(...args);
  startDueJobs = (...args: Parameters<ReturnType<typeof createSchedulerImpl>["startDueJobs"]>) =>
    this.impl.startDueJobs(...args);
}
