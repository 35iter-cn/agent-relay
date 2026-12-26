import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWorkerFactory, createPoolFactory, expandAttachments, isPoolableKind, workerKindFromBin } from "../workers/index.mjs";
import { INTERACTION_REQUEST } from "../workers/contract.mjs";
import { join } from "node:path";
import { appendDailyJsonl, createLog } from "../shared/log.mjs";
import {
  BUDGET_GRACE_MS,
  CONVERSATION_RELOAD_IDLE_MS,
  LOOP_NOTICE_MAX,
  LOOP_NOTICE_MS,
  LOOP_PARK_MS,
  LOOP_RENOTICE_MS,
  NARRATION_MIN_CHARS,
  POOL_ENABLED,
  POOL_FIRST_FRAME_MS,
  POOL_MAX_AGE_MS,
  POOL_MAX_SESSIONS,
  RESTART_EXIT_CODE,
  RESTART_EXIT_DELAY_MS,
  RESTART_SETTLE_MS,
  RESTART_WAIT_MS,
  ROUND_MAX_MS,
  STALL_CHECK_MS,
  STALL_SILENCE_MS,
  STALL_TOOL_MS,
  SYNTHETIC_SETTLE_MS,
  WORKER_IDLE_MS,
} from "../shared/limits.mjs";
import { isoAt, localStamp } from "../shared/time.mjs";
import { pruneOldFiles } from "../shared/retention.mjs";
import { ensurePrivateDir } from "../shared/fs.mjs";
import { ensureRelayShim, pathWith } from "../shared/relay-bin.mjs";
import { pruneState, pruneStateDb } from "../state/prune.mjs";
import { readBootId, shouldAnnounceBoot } from "../shared/boot.mjs";
import { createJob, ctxOf, isConversationCategory, isFinished, kindOf } from "../jobs/model.mjs";
import { readProcStartTicks } from "../jobs/lease.mjs";
import { DELIVERY_RETRY_INTERVAL_MS, DELIVERY_RETRY_WINDOW_MS, MEDIA_RETRY_INTERVAL_MS, MEDIA_RETRY_WINDOW_MS, deliveryError, hashOf, isRetryable, planParts } from "../jobs/delivery.mjs";
import { extractMedia, mediaHash } from "../jobs/media.mjs";
import { declaredTimeoutMs, headOfArgs, readSessionSignal, TOOL_GRACE_MS } from "../jobs/signals.mjs";
import { nextAction } from "../jobs/next-action.mjs";
import { createStateStore } from "../state/store.mjs";
import { openStateDb } from "../state/db.mjs";
import { attachRoundThread, consumeSteers, ensureLoop, purgeLoop, rememberConversation, rememberRound, saveJob, saveLoop, setAgentSession, setRoundAgentSession, touchLoop } from "../state/write.mjs";
import { addressKey, addressOfJob } from "../state/address.mjs";
import { addressBusy, conversationById, conversationIdForKey, lastTurnEndedAt, parseRoundKey, pendingSteers, queuedJobs, roundById, roundFor } from "../state/queries.mjs";
import {
  clearResetPending,
  conversationNeedsReset,
  conversationSoulId,
  conversationsUsingSoul,
  deleteSoul,
  listSouls,
  markSoulChanged,
  requestConversationReset,
  setConversationSoul,
  soulById,
  soulByName,
  soulForConversation,
  upsertSoul,
} from "../state/souls.mjs";
import { SOUL_MAX_BYTES, validateSoulContent, validateSoulName } from "../souls/model.mjs";
import { createNoticeService } from "../notices/service.mjs";
import { resolveNoticeTarget } from "../notices/target.mjs";
import { messageText, replyText } from "./replies.mjs";
import { createPrompts } from "./prompts.mjs";
import { activeLoopCount, canonicalPromptPath, createLoop, isLoopId, loopBotId, loopDir, normalizeLoopTitle, validateBotId, validateLoopPrompt, validateLoopTitle, validateSchedule } from "../loops/model.mjs";
import { resolveLoopPrompt } from "../loops/prompt.mjs";
import { LOOP_ROUNDS_PER_HOUR, loopLateMs, roundSkipReason, roundsInLastHour } from "../loops/schedule.mjs";
import { roundKeyFor, roundTitle, truncateOutput } from "../loops/round.mjs";
import { appendRound, findRound, listRounds, loopHistoryFile, pruneHistory } from "../loops/history.mjs";

const RUNAWAY_PER_HOUR = 12;
/** Re-exported for the tests that pin the worker idle policy; the values live in limits. */
export { SYNTHETIC_SETTLE_MS, WORKER_IDLE_MS };
const PROBE_TIMEOUT_MS = 2_000;
const DEFER_RETRY_MS = 30_000;
const BACKLOG_LIMIT = 200;

const BUDGET_OVERRIDE_CAP = 2;
const BUDGET_NOTICE_RATIO = 0.75;
const RETENTION_MS = 72 * 3_600_000;
const SEEN_RETENTION_MS = 72 * 3_600_000;
const MAX_SEEN = 5000;
const COMMAND_TTL_MS = 10 * 60_000;
/** Asks tolerated in one round before the round is stopped: see `noteInteractionRequest`. */
export const ASK_DECLINE_LIMIT = 3;

const PROMPT_MAX_BYTES = 8 * 1024;
const DEFAULT_GRACE_MS = 6 * 3_600_000;
const REAP_POLL_MS = 50;
const MAX_DELIVERY_ATTEMPTS = 3;
const QUIET_WORD = "NOOP";
const QUIET_DECORATION = /[`*_~]/g;
export const DELIVERY_BACKOFF_MS = [1_500, 5_000, 15_000];
export const SYSTEM_GROUP = "system";
export const LOOP_GROUP = "loop";

export function createCore({ adapter, config, deps = {} }) {
  const now = deps.now ?? (() => Date.now());
  const instanceId = deps.instanceId ?? randomUUID();
  const spawn = deps.spawn ?? spawnProcess;
  const readStartTicks = deps.readStartTicks ?? readProcStartTicks;
  const readBootIdImpl = deps.readBootId ?? readBootId;
  const kill = deps.kill ?? ((target, signal) => process.kill(target, signal));
  const probeAlive = deps.probeAlive ?? ((pid) => {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === "EPERM";
    }
  });
  const log = deps.log ?? createLog();
  const stallGraceMs = deps.stallGraceMs ?? 5_000;
  const exitProcess = deps.exit ?? ((code) => process.exit(code));
  const timings = {
    stallMs: STALL_SILENCE_MS,
    toolStallMs: STALL_TOOL_MS,
    checkMs: STALL_CHECK_MS,
    budgetGraceMs: BUDGET_GRACE_MS,
    firstFrameMs: POOL_FIRST_FRAME_MS,
    roundMaxMs: ROUND_MAX_MS,
    loopNoticeMs: LOOP_NOTICE_MS,
    loopRenoticeMs: LOOP_RENOTICE_MS,
    loopNoticeMax: LOOP_NOTICE_MAX,
    loopParkMs: LOOP_PARK_MS,
    ...(deps.timings ?? {}),
  };
  const restartOpts = {
    waitMs: RESTART_WAIT_MS,
    settleMs: RESTART_SETTLE_MS,
    ...(deps.restart ?? {}),
  };
  const poolOpts = {
    enabled: POOL_ENABLED,
    maxSessions: POOL_MAX_SESSIONS,
    maxAgeMs: POOL_MAX_AGE_MS,
    firstFrameMs: timings.firstFrameMs,
  };
  const deliveryBackoff = Number.isFinite(deps.deliveryRetryMs)
    ? DELIVERY_BACKOFF_MS.map(() => deps.deliveryRetryMs)
    : Array.isArray(deps.deliveryBackoffMs)
      ? deps.deliveryBackoffMs
      : DELIVERY_BACKOFF_MS;
  // production: the db lives under configDir and memory is rebuilt from it; tests without deps.db or config.stateDb still fall back to JSON
  const stateDbFile = deps.db ? null : (typeof config.stateDb === "function" ? config.stateDb() : config.stateDb ?? null);
  const db = deps.db ?? (stateDbFile ? openStateDb(stateDbFile) : null);
  const store = createStateStore({ file: config.stateFile(), db, log, onWrite: deps.onStateWrite ?? null });
  const loopHistoryDir = config.loopHistoryDir ?? join(config.configDir, "loops");
  const state = store.state;
  const save = store.save;
  /** With a db, write this round's terminal state as a row before each save; and write the row id back to the in-memory job (its address). */
  const persistJob = (job) => {
    if (!db) return;
    // a schedule uses the loop-round row id: an explicit integer wins, and this round has no session
    if (job.targetRoundId != null) {
      job.conversationId = null;
      job.targetRoundId = Number(job.targetRoundId);
      return saveJob(db, job, { targetRoundId: job.targetRoundId });
    }
    let conversationId = job.conversationId ?? conversationIdForKey(db, job.key);
    if (!conversationId && String(job.kind) !== "loop") {
      // the session may not have a row yet (e.g. the first message is a schedule): fill it in by key
      conversationId = rememberConversation(db, job, { origin: job.noticeId ? "notice" : "user" })?.conversationId ?? null;
    }
    if (conversationId) {
      job.conversationId = Number(conversationId);
      job.targetRoundId = null;
      return saveJob(db, job, { conversationId: job.conversationId });
    }
    if (String(job.kind) === "loop") return saveJob(db, job);
    // a follow-up schedule has no session but points at a round: that is its place in the db
    const parsed = parseRoundKey(job.key);
    const round = parsed ? roundFor(db, parsed.loopId, parsed.round) : null;
    if (!round) return; // a synthetic round has neither a session nor a round row, so it has no place in the db
    job.targetRoundId = Number(round.id);
    job.conversationId = null;
    saveJob(db, job, { targetRoundId: job.targetRoundId });
  };
  /**
   * Writes coalesce into one snapshot per window (src/state/store.mjs). Anything another
   * process can see — a command result, a platform delivery, process exit — flushes first.
   */
  const flush = () => {
    store.flush?.();
  };
  const notices = deps.notices ?? createNoticeService({ state, save, flush, adapter, now, log, db });
  const prompts = deps.prompts ?? createPrompts({ dir: config.promptsDir, userDir: config.userPromptsDir, log, cli: config.cli, configDir: config.configDir });
  const children = new Map();
  const stallTimers = new Map();
  const workers = new Map();
  /** poolId → ACP pool (grok; pooling is the only grok mode). */
  const pools = new Map();
  /** row address (`c:N`/`r:N`) or transitional display key → { poolId, sessionId }. */
  const poolByKey = new Map();
  const idleTimers = new Map();
  const notes = new Map();

  function takeNote(job) {
    const note = notes.get(job.id);
    notes.delete(job.id);
    return note;
  }

  const runtimeInbounds = new Map();
  const running = new Set();
  /** Per-slot job event handler while a user (or synthetic) job owns the session fanout. */
  const sessionJobHandlers = new Map();
  /** jobId → in-flight progress reaction promise (not persisted on the job). */
  const progressPromises = new Map();
  /** slot → { worker, off } for the durable per-session delivery listener. */
  const sessionDelivery = new Map();
  /** slot → { text, timer, openTool } for in-flight orphan synthetic buffering. */
  const syntheticBuffers = new Map();
  /** slot → last delivered body, in-process only; feeds the synthetic-duplicate log, never the send decision. */
  const lastDeliveredText = new Map();

  /**
   * Runtime Map keys: with a db, prefer `c:N`/`r:N`; fall back to the display key before a row exists.
   * get accepts both keys, so the worker is not lost around stamping the row id.
   */
  function slotFor(key, job = null) {
    if (!db) return key;
    let address = addressOfJob(job);
    if (!address && key) {
      const conversationId = conversationIdForKey(db, key);
      if (conversationId != null) address = { conversationId: Number(conversationId) };
      else {
        const parsed = parseRoundKey(key);
        const round = parsed ? roundFor(db, parsed.loopId, parsed.round) : null;
        if (round?.id != null) address = { loopRoundId: Number(round.id) };
      }
    }
    return addressKey(address) ?? key;
  }

  function mapGet(map, key, job = null) {
    const slot = slotFor(key, job);
    if (map.has(slot)) return map.get(slot);
    if (slot !== key && map.has(key)) return map.get(key);
    return undefined;
  }

  function mapHas(map, key, job = null) {
    const slot = slotFor(key, job);
    return map.has(slot) || (slot !== key && map.has(key));
  }

  function mapSet(map, key, value, job = null) {
    const slot = slotFor(key, job);
    map.set(slot, value);
    if (slot !== key) map.delete(key);
    return slot;
  }

  function mapDelete(map, key, job = null) {
    const slot = slotFor(key, job);
    map.delete(slot);
    if (slot !== key) map.delete(key);
  }

  const workerIdleMs = Number.isFinite(deps.workerIdleMs) ? deps.workerIdleMs : WORKER_IDLE_MS;
  const syntheticSettleMs = Number.isFinite(deps.syntheticSettleMs) ? deps.syntheticSettleMs : SYNTHETIC_SETTLE_MS;
  const logDir = join(config.logDir, adapter.name);
  const commandDir = config.commandDir();
  ensurePrivateDir(logDir);
  ensurePrivateDir(commandDir);

  const isoNow = () => isoAt(now());
  const backlogLimit = Number(deps.backlogLimit ?? BACKLOG_LIMIT);
  let backlogNotified = false;

  /**
   * A backlog is a circuit breaker, not a tuning knob: normal bursts never reach it.
   * The incident drops exactly one message and tells the system group once.
   */
  function guardBacklog(job) {
    if (state.inbox.length < backlogLimit) {
      backlogNotified = false;
      return false;
    }
    appendLog({ event: "queue-backlog", job: job.id, key: job.key, backlog: state.inbox.length });
    if (!backlogNotified) {
      backlogNotified = true;
      const at = now();
      void notices.emit({ head: messageText("N4001", at), group: SYSTEM_GROUP, at }).catch((error) =>
        log("warn", "queue-backlog-notice", String(error?.message ?? error)),
      );
    }
    return true;
  }

  /** The bare identifier line under a notice: job id, plus the loop round when there is one. */
  function identifierLine(job) {
    const loop = job?.loop;
    if (!loop?.id) return String(job?.id ?? "");
    return `${job.id} · ${loop.id} round ${loop.round}`;
  }

  function terminationCode(job) {
    return kindOf(job) === "loop" ? "E5002" : "E5001";
  }

  function appendLog(record) {
    appendDailyJsonl(logDir, record, { now });
  }

  /**
   * A conversation is warm when the state already holds its harness handle: the file path
   * an ACP-free harness resumes by (pi, omp) or the session id the server-side harnesses
   * need (grok, opencode). Nothing here knows where a harness keeps its sessions.
   */
  function sessionBound(entry) {
    return Boolean(entry?.harnessSessionId || entry?.harnessSessionFile);
  }

  function sessionFileFor(key) {
    const file = state.convs?.[key]?.harnessSessionFile ?? null;
    return file || null;
  }

  function fallbackActivityAt(job, key) {
    const file = sessionFileFor(key);
    if (file) {
      try {
        return statSync(file).mtimeMs;
      } catch {}
    }
    return job.lease?.startedAt ?? Date.parse(job.createdAt);
  }

  function progress(job, key) {
    const activity = job.activity;
    if (activity && Number.isFinite(activity.at)) {
      return activity.open ? { kind: "tool", at: activity.at, tool: activity.open } : { kind: "entry", at: activity.at, tool: null };
    }
    const signal = readSessionSignal(sessionFileFor(key));
    if (signal.ok) {
      if (signal.open && Number.isFinite(signal.open.startedAt)) return { kind: "tool", at: signal.open.startedAt, tool: signal.open };
      if (Number.isFinite(signal.lastEntryAt)) return { kind: "entry", at: signal.lastEntryAt, tool: null };
    }
    return { kind: "fallback", at: fallbackActivityAt(job, key), tool: null };
  }

  async function checkStall(job) {
    if (job.status !== "running" || job.stallNotifiedAt) return null;
    const activity = progress(job, job.key);
    // Before first content frame: firstFrameMs applies only when there is no real
    // tool/entry activity yet (session-file or event). Pi e2e / RPC still stall on tools.
    if (job.waitingFirstFrame && activity.kind === "fallback") {
      const waitingAt = Number(job.turnWaitingAt) || Number(job.lease?.startedAt) || Date.parse(job.createdAt);
      const silenceMs = now() - waitingAt;
      if (!Number.isFinite(silenceMs) || silenceMs < timings.firstFrameMs) return null;
      job.stallNotifiedAt = isoNow();
      job.stallSilenceMs = silenceMs;
      job.stallReason = "first_frame";
      job.stallTool = null;
      job.stallRunningMs = null;
      job.lastActivityAt = isoAt(waitingAt);
      save();
      appendLog({ event: "stall", job: job.id, key: job.key, session: job.session, silenceMs, reason: job.stallReason, pid: job.lease?.pid ?? null });
      try {
        const noticedAt = now();
        return await notices.emit({
          head: messageText("N3001", noticedAt),
          text: identifierLine(job),
          group: SYSTEM_GROUP,
          botId: botIdOfJob(job),
          at: noticedAt,
        });
      } catch (error) {
        log("error", "stall-notify", String(error?.message ?? error));
        return null;
      }
    }
    const { kind, at, tool } = activity;
    const silenceMs = now() - at;
    if (!Number.isFinite(silenceMs)) return null;
    const declared = declaredTimeoutMs(tool);
    if (declared !== null && silenceMs < declared + TOOL_GRACE_MS) return null;
    if (silenceMs < (kind === "tool" ? timings.toolStallMs : timings.stallMs)) return null;
    job.stallNotifiedAt = isoNow();
    job.stallSilenceMs = silenceMs;
    job.stallReason = kind === "tool" ? "tool" : kind === "entry" ? "silent" : "fallback";
    job.stallTool = tool?.name ?? null;
    job.stallRunningMs = kind === "tool" ? silenceMs : null;
    job.lastActivityAt = isoAt(at);
    save();
    appendLog({ event: "stall", job: job.id, key: job.key, session: job.session, silenceMs, reason: job.stallReason, tool: job.stallTool, callIds: tool?.callIds ?? [], runningMs: job.stallRunningMs, pid: job.lease?.pid ?? null });
    try {
      const noticedAt = now();
      const notice = await notices.emit({
        head: messageText("N3001", noticedAt),
        text: identifierLine(job),
        group: SYSTEM_GROUP,
        botId: botIdOfJob(job),
        at: noticedAt,
      });
      save();
      return notice;
    } catch (error) {
      log("error", "stall-notify", String(error?.message ?? error));
      return null;
    }
  }

  function roundStartedAt(job) {
    return job.lease?.startedAt ?? job.startedAt ?? Date.parse(job.createdAt);
  }

  function botIdOfJob(job) {
    if (job?.inbound?.botId) return String(job.inbound.botId);
    if (job?.loop?.id) {
      const loop = state.loops?.[job.loop.id];
      if (loop) return loopBotId(loop);
    }
    const match = String(job?.key ?? "").match(/^slack-\d+-([a-z][a-z0-9-]{0,15})$/);
    return match?.[1] ?? "pi";
  }

  async function checkLoopHealth(job) {
    if (kindOf(job) !== "loop" || job.status !== "running") return null;
    const elapsed = now() - roundStartedAt(job);
    if (!Number.isFinite(elapsed)) return null;
    if (timings.loopParkMs > 0 && elapsed >= timings.loopParkMs) return parkLoopRound(job, elapsed);
    if (!(timings.loopNoticeMs > 0) || elapsed < timings.loopNoticeMs) return null;
    const count = Number(job.loopNoticeCount ?? 0);
    if (count > timings.loopNoticeMax) return null;
    const lastAt = Date.parse(job.loopNoticeAt ?? "");
    if (count > 0 && (!Number.isFinite(lastAt) || now() - lastAt < timings.loopRenoticeMs)) return null;
    job.loopNoticeCount = count + 1;
    job.loopNoticeAt = isoNow();
    save();
    appendLog({ event: "loop-running-notice", job: job.id, key: job.key, session: job.session, elapsedMs: elapsed, count: job.loopNoticeCount });
    try {
      const noticedAt = now();
      await notices.emit({
        head: messageText("N3002", noticedAt),
        text: identifierLine(job),
        group: SYSTEM_GROUP,
        botId: botIdOfJob(job),
        at: noticedAt,
      });
    } catch (error) {
      log("error", "loop-running-notice", String(error?.message ?? error));
      return null;
    }
    return "noticed";
  }

  async function parkLoopRound(job, elapsed) {
    if (job.loopParkedAt) return null;
    const { at: lastAt } = progress(job, job.key);
    const billedMinutes = Math.max(0, Math.round((lastAt - roundStartedAt(job)) / 60_000));
    job.loopParkedAt = isoNow();
    job.parkedRoundMinutes = billedMinutes;
    job.cutoffAt = isoAt(lastAt);
    save();
    appendLog({ event: "loop-parked", job: job.id, key: job.key, session: job.session, elapsedMs: elapsed, minutes: billedMinutes });
    await terminate(job.key, "E5002", job);
    return "parked";
  }

  function budgetOf(job) {
    if (kindOf(job) === "loop") return 0;
    const asked = Number(job.budgetMs);
    if (!Number.isFinite(asked) || asked <= 0) return timings.roundMaxMs;
    return Math.min(asked, timings.roundMaxMs * BUDGET_OVERRIDE_CAP);
  }

  async function checkBudget(job) {
    if (job.status !== "running" || job.budgetEndedAt) return null;
    const budget = budgetOf(job);
    if (!(budget > 0)) return null;
    const elapsed = now() - roundStartedAt(job);
    if (elapsed < budget) {
      if (elapsed >= budget * BUDGET_NOTICE_RATIO && !job.budgetNoticedAt) {
        job.budgetNoticedAt = isoNow();
        save();
        appendLog({ event: "budget-notice", job: job.id, key: job.key, elapsedMs: elapsed, budgetMs: budget });
        try {
          const noticedAt = now();
          await notices.emit({
            head: messageText("N3002", noticedAt),
            text: identifierLine(job),
            group: SYSTEM_GROUP,
            at: noticedAt,
          });
        } catch (error) {
          log("error", "budget-notice", String(error?.message ?? error));
        }
      }
      return null;
    }
    const { tool } = progress(job, job.key);
    if (tool && !job.budgetGracedAt) {
      job.budgetGracedAt = isoNow();
      job.budgetEndsAt = isoAt(now() + timings.budgetGraceMs);
      save();
      appendLog({ event: "budget-grace", job: job.id, key: job.key, tool: tool.name ?? null, graceMs: timings.budgetGraceMs });
      return null;
    }
    if (job.budgetGracedAt && now() < Date.parse(job.budgetEndsAt ?? "")) return null;
    job.budgetEndedAt = isoNow();
    job.autoTerminated = isoNow();
    job.cutoffAt = isoAt(now());
    save();
    appendLog({ event: "budget-timeout", job: job.id, key: job.key, session: job.session, elapsedMs: elapsed, budgetMs: budget });
    await terminate(job.key, "E5001", job);
    return "terminated";
  }

  function latestJobFor(key) {
    return Object.values(state.jobs)
      .filter((job) => job.key === key)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] ?? null;
  }

  async function replyToJob(job, text) {
    if (!job) return false;
    try {
      flush();
      await adapter.reply(sendContext(job), text);
      return true;
    } catch (error) {
      log("error", "action-reply", String(error?.message ?? error));
      return false;
    }
  }

  async function redeliver({ job: jobId = null, key = "" } = {}) {
    const target = (jobId ? state.jobs[jobId] : null) ?? latestJobFor(String(key || jobId || ""));
    // nothing to do is a rejection, not a success: for the CLI, refused is the only honest channel.
    if (!target || !target.answer) return { rejected: "nothing-to-redeliver", job: target?.id ?? null, key: String(key || jobId || "") };
    target.status = "answered";
    target.error = undefined;
    target.deliveryAttempts = 0;
    target.updatedAt = isoNow();
    save();
    const status = await deliver(target);
    // deliver's terminal states are done / retrying / failed. Only done counts as delivered; failed is already a rejection,
    // and retrying must be told to the caller as-is, not read as "already redelivered".
    if (status === "failed") return { rejected: "delivery-failed", job: target.id, key: target.key };
    return { job: target.id, key: target.key, outcome: status === "done" ? "delivered" : status };
  }

  function dropQueued(key) {
    const dropped = [];
    for (const [id, job] of Object.entries(state.jobs)) {
      if (!job || job.key !== key || job.status !== "queued") continue;
      job.status = "cancelled";
      job.error = "stopped";
      job.updatedAt = isoNow();
      persistJob(job);
      dropped.push(id);
    }
    if (dropped.length) state.inbox = state.inbox.filter((id) => !dropped.includes(id));
    if (dropped.length) save();
    return dropped;
  }

  function notRunningText() {
    return replyText("E1002", now());
  }

  async function finishStalled({ key, action, text }) {
    const activeId = state.convs[key]?.activeJob;
    const active = activeId ? state.jobs[activeId] : null;
    const runningNow = Boolean(active) && mapHas(children, key);
    if (!runningNow) {
      const dropped = dropQueued(key);
      if (!dropped.length) {
        const target = active ?? latestJobFor(key);
        appendLog({ event: "action", action, key, job: target?.id ?? null, note: "not-running" });
        if (target) await replyToJob(target, notRunningText());
        return false;
      }
      appendLog({ event: "action", action, key, job: dropped.join(","), note: "dequeued" });
      if (action !== "restart") {
        await replyToJob(active ?? latestJobFor(key), replyText("E1003", now()));
        return true;
      }
    }
    const job = runningNow ? active : null;
    let outcome = "dequeued";
    if (job) {
      const lastAt = Date.parse(job.lastActivityAt ?? "");
      const notifiedAt = Date.parse(job.stallNotifiedAt ?? "");
      const stalled = [lastAt, notifiedAt].some(Number.isFinite);
      const at = stalled ? [lastAt, notifiedAt].find(Number.isFinite) : now();
      job.stallCancelled = true;
      job.cutoffAt = isoAt(at);
      job.cutoffBasis = stalled ? "progress" : "stop";
      save();
      outcome = await terminate(key, terminationCode(job), job);
      job.updatedAt = isoNow();
      save();
      appendLog({ event: "action", action, key, job: job.id, outcome });
      if (action !== "restart") return true;
    } else {
      appendLog({ event: "action", action, key, job: null, outcome });
    }
    const base = latestJobFor(key) ?? job;
    if (!base) return false;
    spawnSuccessor(base, key, text);
    return true;
  }

  function spawnSuccessor(base, key, text) {
    const prompt = [String(text ?? "").trim(), prompts.restartPrompt()].filter(Boolean).join("\n\n");
    const inbound = {
      ...base.inbound,
      key,
      session: base.session,
      noticeId: null,
      name: null,
      promptFile: null,
      dedupeId: `stall-restart-${now()}`,
      text: prompt,
      rootText: base.inbound?.rootText ?? prompt,
    };
    const next = createJob(state, inbound, isoNow);
    next.auto = "stall-restart";
    const loop = kindOf(base) === "loop" ? loopOfRound(base) : null;
    if (loop) {
      next.kind = "loop";
      next.loop = { ...loop, resume: true };
      next.targetRoundId = base.targetRoundId ?? (db ? roundFor(db, loop.id, loop.round)?.id ?? null : null);
    }
    state.jobs[next.id] = next;
    state.inbox.push(next.id);
    state.seen[inbound.dedupeId] = next.id;
    save();
    appendLog({ event: "restart", job: next.id, from: base.id ?? null, key });
    drainInbox();
    return next;
  }

  function migrateScheduledPrompts() {
    let moved = 0;
    for (const job of Object.values(state.jobs ?? {})) {
      if (job.status !== "scheduled") continue;
      const inbound = job.inbound ?? {};
      if (inbound.promptFile) continue;
      const raw = String(inbound.name ?? inbound.dedupeId ?? "");
      if (!raw) continue;
      let name = raw.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+/, "");
      if (!name) continue;
      if (name.length > 64) name = name.slice(0, 64);
      if (!NAME_PATTERN.test(name)) continue;
      if (name !== raw && (state.seen?.[name] || existsSync(promptPathFor(name)))) {
        const base = name.slice(0, 60);
        let seq = 2;
        while (state.seen?.[`${base}-${seq}`] || existsSync(promptPathFor(`${base}-${seq}`))) seq += 1;
        name = `${base}-${seq}`;
      }
      try {
        if (!existsSync(promptPathFor(name))) writePromptFile(name, String(inbound.text ?? ""));
        inbound.name = name;
        inbound.promptFile = promptPathFor(name);
        state.seen[name] = job.id;
        moved += 1;
      } catch (error) {
        log("warn", "prompt-migrate", job.id, String(error?.message ?? error));
      }
    }
    if (moved) {
      save();
      log("info", "prompt-migrate", `${moved} scheduled jobs`);
    }
  }

  function jobById(id) {
    return state.jobs?.[String(id ?? "")] ?? null;
  }

  // A restart is a request the platform records, not a shell command: the daemon
  // knows when its own rounds are done, and the new instance closes the loop.
  function busyCounts() {
    let running = 0;
    let queued = 0;
    let fresh = 0;
    for (const job of Object.values(state.jobs ?? {})) {
      if (!job) continue;
      if (job.status === "running") running += 1;
      else if (job.status === "queued") queued += 1;
      else if (isFinished(job)) {
        const at = Date.parse(job.updatedAt ?? "");
        if (Number.isFinite(at) && now() - at < restartOpts.settleMs) fresh += 1;
      }
    }
    return { running, queued, fresh, active: running + queued };
  }

  function finishedSince(requestedAt) {
    const since = Date.parse(requestedAt ?? "");
    if (!Number.isFinite(since)) return 0;
    return Object.values(state.jobs ?? {}).filter((job) => job && isFinished(job) && Date.parse(job.updatedAt ?? "") >= since).length;
  }

  async function noticeRestart(code, event, fields = {}) {
    appendLog({ event, ...fields });
    try {
      const at = now();
      await notices.emit({ head: messageText(code, at), group: SYSTEM_GROUP, at });
    } catch (error) {
      log("warn", "restart-notice", String(error?.message ?? error));
    }
  }

  // One slot, seq always grows: a newer request replaces the older one outright.
  function requestRestart({ waitMs = restartOpts.waitMs, reason = "", by = "" } = {}) {
    const previous = state.restart ?? null;
    const seq = Number(previous?.seq ?? 0) + 1;
    const at = now();
    const asked = Number(waitMs);
    const wait = Number.isFinite(asked) && asked > 0 ? asked : 0;
    const deadlineAt = wait > 0 ? isoAt(at + wait) : null;
    state.restart = {
      seq,
      status: "pending",
      requestedAt: isoAt(at),
      by: String(by ?? ""),
      reason: String(reason ?? ""),
      waitMs: wait,
      deadlineAt,
      startedAt: null,
      completedAt: null,
      waitedMs: 0,
      finishedJobs: 0,
      error: null,
    };
    save();
    const busy = busyCounts();
    const replaced = previous?.seq ?? null;
    appendLog({ event: "restart-request", request: seq, replaced, waitMs: wait, active: busy.active, queued: busy.queued, deadlineAt });
    return { request: seq, status: "pending", active: busy.active, queued: busy.queued, superseded: replaced, deadlineAt };
  }

  function cancelRestart({ by = "" } = {}) {
    const req = state.restart;
    if (!req) return { rejected: "nothing-pending" };
    if (req.status === "stopping") return { rejected: "already-stopping" };
    if (req.status !== "pending") return { rejected: "nothing-pending" };
    req.status = "cancelled";
    req.cancelledAt = isoNow();
    req.cancelledBy = String(by ?? "");
    save();
    appendLog({ event: "restart-cancel", request: req.seq, by: String(by ?? "") });
    return { request: req.seq, outcome: "cancelled" };
  }

  async function checkRestart() {
    const req = state.restart;
    if (!req || req.status !== "pending") return null;
    const at = now();
    if (req.deadlineAt && at >= Date.parse(req.deadlineAt)) {
      req.status = "expired";
      req.waitedMs = at - Date.parse(req.requestedAt);
      save();
      await noticeRestart("E6001", "restart-expired", {
        request: req.seq,
        waitedMs: req.waitedMs,
      });
      return "expired";
    }
    const busy = busyCounts();
    if (busy.active > 0 || busy.fresh > 0) return null;
    req.status = "stopping";
    req.startedAt = isoAt(at);
    req.waitedMs = at - Date.parse(req.requestedAt);
    req.finishedJobs = finishedSince(req.requestedAt);
    save();
    // The exit is about to take this process down: the request's state has to be on
    // disk before it is, or the next instance restarts all over again.
    flush();
    appendLog({ event: "restart-stopping", request: req.seq, waitedMs: req.waitedMs, finished: req.finishedJobs });
    // 75 is the one cross-platform contract: systemd's Restart=always, launchd's
    // KeepAlive and the Windows task's wrapper loop all pull the daemon back up.
    // Without a supervisor nobody does — that is what `up` is for.
    setTimeout(() => {
      appendLog({ event: "restart-exit", request: req.seq });
      exitProcess(RESTART_EXIT_CODE);
    }, RESTART_EXIT_DELAY_MS).unref();
    return "stopping";
  }

  async function cancelJob({ job: jobId } = {}) {
    const job = jobById(jobId);
    if (!job) return { rejected: "unknown" };
    if (job.status === "scheduled") return { rejected: "not-running", job: job.id };
    if (job.status === "queued") {
      state.inbox = state.inbox.filter((id) => id !== job.id);
      job.status = "cancelled";
      job.error = "cancelled";
      job.updatedAt = isoNow();
      await clearProgress(job);
      persistJob(job);
      save();
      await replyToJob(job, replyText("E1003", now()));
      return { job: job.id, outcome: "cancelled" };
    }
    if (isFinished(job)) return { rejected: "nothing-to-cancel", job: job.id };
    const ok = await finishStalled({ key: job.key, action: "cancel" });
    return ok ? { job: job.id, outcome: "cancelled" } : { rejected: "nothing-to-cancel", job: job.id };
  }

  async function restartJob({ job: jobId, text = "" } = {}) {
    const job = jobById(jobId);
    if (!job) return { rejected: "unknown" };
    if (job.status === "scheduled") return { rejected: "not-running", job: job.id };
    if (isFinished(job)) {
      if (!job.loopParkedAt) return { rejected: "not-running", job: job.id };
      const next = spawnSuccessor(job, job.key, text);
      return { job: job.id, outcome: "restarted", next: next.id };
    }
    const ok = await finishStalled({ key: job.key, action: "restart", text });
    return ok ? { job: job.id, outcome: "restarted" } : { rejected: "not-running", job: job.id };
  }

  async function drainCommands() {
    let names = [];
    try {
      names = readdirSync(commandDir).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return 0;
    }
    let handled = 0;
    for (const name of names) {
      const file = join(commandDir, name);
      let command = null;
      try {
        command = JSON.parse(readFileSync(file, "utf8"));
      } catch {}
      try {
        unlinkSync(file);
      } catch {}
      if (!command) continue;
      const writtenAt = Date.parse(command.at ?? "");
      if (!Number.isFinite(writtenAt) || now() - writtenAt > COMMAND_TTL_MS) continue;
      let result = { ok: true };
      try {
        if (command.op === "emit") {
          const thread = String(command.thread ?? "").trim() || null;
          // the target is resolved here exactly once: group name, channel id, thread ownership, default group — using the db's facts,
          // not the snapshot in the caller's hand. An old CLI put the resolved result in group; this still catches it.
          const target = resolveNoticeTarget(config, {
            channel: command.channel || command.group || "",
            thread,
            state,
          });
          if (target.refused) {
            result = { ok: false, refused: target.refused };
          } else {
            await notices.emit({
              head: command.head ?? "",
              text: command.text ?? "",
              prompt: command.prompt ?? "",
              channel: target.channel ?? null,
              group: target.group ?? "",
              thread,
              at: Number.isFinite(Date.parse(command.at ?? "")) ? Date.parse(command.at) : writtenAt,
            });
          }
        } else if (command.op === "schedule") {
          const outcome = await scheduleJob(command);
          appendLog({ event: "command-schedule", ...outcome, key: String(command.key ?? "") });
          result = outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
        } else if (command.op === "loop-list") {
          result = { ok: true, loops: state.loops ?? {} };
        } else if (command.op === "list-jobs") {
          const scheduledOnly = command.scheduledOnly === true;
          const rows = Object.values(state.jobs ?? {})
            .filter((job) => (scheduledOnly ? job.status === "scheduled" : job.status === "scheduled" || job.status === "running"))
            .filter((job) => !command.key || job.key === command.key)
            .sort((a, b) => String(a.dueAt ?? "").localeCompare(String(b.dueAt ?? "")))
            .map((job) => `${job.status}\t${job.id}\t${job.key}\t${job.inbound?.name ?? "-"}\t${job.dueAt ?? "-"}\t${job.inbound?.promptFile ?? String(job.inbound?.text ?? "").split("\n")[0].slice(0, 60)}`);
          result = { ok: true, rows };
        } else if (command.op === "cancel-schedule") {
          const outcome = cancelScheduled(command);
          appendLog({ event: "command-cancel-schedule", ...outcome, name: String(command.name ?? "") });
          result = outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
        } else if (command.op === "cancel-job") {
          const outcome = await cancelJob(command);
          appendLog({ event: "command-cancel-job", ...outcome, job: String(command.job ?? "") });
          result = outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
        } else if (command.op === "restart-job") {
          const outcome = await restartJob(command);
          appendLog({ event: "command-restart-job", ...outcome, job: String(command.job ?? "") });
          result = outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
        } else if (command.op === "restart") {
          const outcome = requestRestart(command);
          result = { ok: true, ...outcome };
        } else if (command.op === "restart-cancel") {
          const outcome = cancelRestart(command);
          result = outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
        } else if (command.op === "restart-status") {
          result = { ok: true, restart: state.restart ?? null };
        } else if (command.op === "stop") {
          result = { ok: true };
        } else if (command.op === "redeliver") {
          const outcome = await redeliver(command);
          appendLog({ event: "command-redeliver", ...outcome });
          result = outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
        } else if (String(command.op ?? "").startsWith("soul-")) {
          const outcome = applySoulCommand(command);
          result = outcome?.refused ? { ok: false, refused: outcome.refused } : { ok: true, ...outcome };
        } else if (String(command.op ?? "").startsWith("conversation-")) {
          const outcome = applyConversationCommand(command);
          result = outcome?.refused ? { ok: false, refused: outcome.refused } : { ok: true, ...outcome };
        } else if (String(command.op ?? "").startsWith("loop-")) {
          const outcome = await applyLoopCommand(command);
          appendLog({ event: command.op, ...outcome });
          result = outcome?.refused ? { ok: false, refused: outcome.refused } : { ok: true, ...outcome };
        } else {
          log("warn", "command-unknown", String(command.op ?? ""), "ignored");
          result = { ok: false, refused: "unknown-command" };
        }
        handled += 1;
      } catch (error) {
        log("error", "command", String(error?.message ?? error));
        result = { ok: false, refused: "failed" };
      }
      try {
        // The CLI reads this file after the result lands: flush before publishing it.
        flush();
        writeFileSync(`${file}.result`, JSON.stringify(result), { mode: 0o600 });
      } catch (error) {
        log("warn", "command-result", String(error?.message ?? error));
      }
      if (command.op === "stop") {
        // `down` without a supervisor: the receipt is on disk and the state is
        // flushed, so the daemon leaves through the front door. Exit 0 — no
        // supervisor pulls a plain exit up, and nothing should.
        flush();
        exitProcess(0);
      }
    }
    return handled;
  }

  function pruneSeen() {
    const ids = Object.keys(state.seen);
    if (!ids.length) return;
    const cutoff = now() - SEEN_RETENTION_MS;
    for (const dedupeId of ids) {
      const value = state.seen[dedupeId];
      const job = value === "legacy" ? null : state.jobs[value];
      if (job && !isFinished(job)) continue;
      const stamp = job ? Date.parse(job.updatedAt) : 0;
      if (job && Number.isFinite(stamp) && stamp > cutoff) continue;
      if (ids.length > MAX_SEEN || (job && Number.isFinite(stamp) && stamp <= cutoff)) delete state.seen[dedupeId];
    }
  }

  function runtimeInbound(job) {
    let inbound = runtimeInbounds.get(job.id);
    if (!inbound) {
      inbound = { ...job.inbound, key: job.key, session: job.session, noticeId: job.noticeId ?? null };
      runtimeInbounds.set(job.id, inbound);
    }
    return inbound;
  }

  function isScheduled(job) {
    return kindOf(job) === "scheduled";
  }

  function scheduledBrief(job) {
    const file = String(job.inbound?.promptFile ?? "").trim();
    if (file) {
      try {
        const text = readFileSync(file, "utf8").trim();
        if (text) return text;
      } catch {}
    }
    return String(job.inbound?.text ?? "").trim();
  }

  function scheduledFields(job) {
    return {
      task_kind: kindOf(job),
      schedule_name: String(job.inbound?.name ?? "").trim(),
      schedule_at: String(job.dueAt ?? "").trim(),
      schedule_late_seconds: Number(job.lateMs) > 0 ? String(Math.round(Number(job.lateMs) / 1000)) : "",
    };
  }

  function isScheduledLike(job) {
    return isScheduled(job) || kindOf(job) === "wake";
  }

  function buildPrompt(job, entry, full) {
    const inbound = runtimeInbound(job);
    const conversationId = db ? conversationIdForKey(db, job.key) : null;
    const extra = { conversation_id: conversationId == null ? "" : String(conversationId) };
    // the identity enters the prompt only on the session's first round: binding already forced a session swap, and later rounds still have it in context.
    const soul = full && db && conversationId != null ? soulForConversation(db, conversationId) : null;
    // the cold-start's cause lives only for this round: once said it is gone, not stored in any db column.
    const reload = takeReload(entry);
    const base = { adapter, inbound, extra, soul, reload };
    if (kindOf(job) === "loop" && job.loop) {
      if (job.loop.resume && !full) return prompts.turnMessage({ adapter, inbound });
      return prompts.loopRound({ ...base, loop: job.loop });
    }
    if (isScheduledLike(job)) return prompts.scheduled({ ...base, ...scheduledFields(job), brief: scheduledBrief(job), full });
    if (job.noticeId) {
      const notice = notices.get(job.noticeId);
      if (notice) return prompts.noticeReply({ ...base, notice });
    }
    return prompts.conversation(base);
  }

  /**
   * Make the next round really swap the harness session: clear both handles (the one in the db and the in-memory projection), and close
   * the still-live worker — otherwise acquireWorker would reuse it directly and the old context would stay inside.
   * Four things set this: swapping the identity, editing the identity's body, `conversation reload`, idle too long; they all come here the same way.
   * The close happens at the round's start, without interrupting the round that is answering. The session's identity (`soul_id`) does not move.
   */
  async function resetConversationSession(job, entry, reason = "reset") {
    const conversationId = db ? conversationIdForKey(db, job.key) : null;
    if (conversationId == null) return false;
    // the dropped handle must be taken before it is cleared: the reloaded round's first prompt must say who it was.
    const dropped = entry?.harnessSessionId ?? entry?.harnessSessionFile ?? null;
    const worker = mapGet(workers, job.key, job);
    if (worker && !worker.exited()) {
      try {
        await worker.close();
      } catch (error) {
        log("warn", "session-reset-close", String(error?.message ?? error));
      }
    }
    mapDelete(workers, job.key, job);
    mapDelete(children, job.key, job);
    // A pooled harness indexes the live session by key too; a stale entry would hand the
    // old session straight back to acquirePooledSession.
    mapDelete(poolByKey, job.key, job);
    if (entry) {
      entry.harnessSessionId = null;
      entry.harnessSessionFile = null;
      // this round's first prompt uses these two fields to know "it is a cold start, and who the previous session was".
      entry.resetReason = reason;
      entry.resetSession = dropped;
    }
    setAgentSession(db, conversationId, null);
    clearResetPending(db, conversationId);
    appendLog({ event: "session-reset", key: job.key, conversation: conversationId, reason, session: dropped });
    return true;
  }

  /** The cold-start note belongs only to that round's first prompt: taking it consumes it, a retry will not get it again. */
  function takeReload(entry) {
    const reason = String(entry?.resetReason ?? "");
    if (!reason) return null;
    const reload = { reason, previous: entry.resetSession ?? null };
    delete entry.resetReason;
    delete entry.resetSession;
    return reload;
  }

  /**
   * Is the idle mark due? Without a harness handle there is no context to drop, so it does not count.
   * The clock takes the moment the last round ended, not the thread's last message — the user just speaking does not mean the session is still hot.
   */
  function idleReloadDue(conversationId, job, entry) {
    if (!sessionBound(entry)) return false;
    const endedAt = lastTurnEndedAt(db, conversationId, { excludeJobId: Number(String(job.id ?? "").replace(/^job-/, "")) });
    if (endedAt == null) return false;
    return now() - endedAt > CONVERSATION_RELOAD_IDLE_MS;
  }

  /** When due, first swap the session that should be swapped, then enter this round; when not due, just run. */
  function prepareTurn(job, entry) {
    if (!db) return null;
    // schedule / wake are rounds that "continue the previous session": they do not carry a cold start, and should not
    // lose memory because of one reload (after #135 scheduled has no cold prompt). The mark stays on the session, landing on the next ordinary message.
    if (isScheduledLike(job) || kindOf(job) === "loop") return null;
    const conversationId = conversationIdForKey(db, job.key);
    if (conversationId == null) return null;
    // the set ones (identity swap / `conversation reload`) go first: that is a cold start the person explicitly asked for.
    if (conversationNeedsReset(db, conversationId)) return resetConversationSession(job, entry, "reset");
    if (!idleReloadDue(conversationId, job, entry)) return null;
    return resetConversationSession(job, entry, "idle");
  }

  function execute(job, entry) {
    const ready = prepareTurn(job, entry);
    if (ready && typeof ready.then === "function") return ready.then(() => runTurn(job, entry));
    return runTurn(job, entry);
  }

  function runTurn(job, entry) {
    if (!job.loop && job.targetRoundId != null) {
      const loop = loopOfRound(job);
      if (loop) job.loop = { ...loop, resume: true };
    }
    const inbound = runtimeInbound(job);
    const full = !sessionBound(entry);
    if (isScheduledLike(job) || kindOf(job) === "loop") {
      const built = buildPrompt(job, entry, full);
      const render = (prompt) => {
        if (kindOf(job) === "loop" && !String(prompt ?? "").trim()) {
          appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
          job.status = "failed";
          job.error = "empty-prompt";
          job.loopRoundStatus = "failed";
          job.updatedAt = isoNow();
          persistJob(job);
          save();
          return finishRound(job);
        }
        return spawnWorker(job, entry, inbound, prompt, false);
      };
      return typeof built?.then === "function" ? built.then(render) : render(built);
    }
    if (!full) return spawnWorker(job, entry, inbound, prompts.turnMessage({ adapter, inbound }), false);
    const built = buildPrompt(job, entry, full);
    const run = (prompt) => {
      if (String(prompt ?? "").trim()) return spawnWorker(job, entry, inbound, prompt, true);
      appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
      job.error = "empty-prompt";
      save();
      return applyWorkerResult(job, entry, inbound, { code: "E1001", raw: "empty-prompt", status: "failed", started: now(), mode: "rpc" });
    };
    if (typeof built?.then === "function") return built.then(run);
    return run(built);
  }

  /**
   * A harness asked for input no thread can render. The worker has already answered the
   * protocol, so the round is not stuck on this request; what is left is telling the model
   * so in the kernel's own words, and stopping a round that keeps asking.
   *
   * One ask: the harness's tool result already says "ask differently"; a worker with a
   * native steer also gets the kernel's note, which is the only voice a pi extension sees.
   * Three asks in one round (`ASK_DECLINE_LIMIT`): stop the round and bill it to E3002.
   */
  async function noteInteractionRequest(job, key, record) {
    const worker = mapGet(children, key);
    const n = Number(job.askDeclines ?? 0) + 1;
    job.askDeclines = n;
    job.askDeclinedAt = isoNow();
    job.updatedAt = job.askDeclinedAt;
    save();
    let steered = null;
    if (n >= ASK_DECLINE_LIMIT) {
      notes.set(job.id, "E3002");
      appendLog({ event: "ask-limit", job: job.id, key, n });
      try {
        await worker?.abort?.();
      } catch (error) {
        log("warn", "ask-abort", String(error?.message ?? error));
      }
    } else if (worker?.steerMode === "native") {
      try {
        steered = (await worker.steer({ text: prompts.message("ask-unavailable.md") })) ?? null;
      } catch (error) {
        log("warn", "ask-steer", String(error?.message ?? error));
      }
    } else {
      // No native steer: the note cannot land in this turn (ACP refuses a second prompt on a
      // live turn). Cancel the turn; runRpcJob sends the note as the round's next prompt.
      // `chat_about_this` told the model someone is there to discuss; the note says nobody saw it.
      job.askRestart = true;
      save();
      try {
        await worker?.abort?.();
      } catch (error) {
        log("warn", "ask-abort", String(error?.message ?? error));
      }
    }
    appendLog({
      event: "ask-declined",
      job: job.id,
      key,
      harness: worker?.kind ?? null,
      method: record.method ?? null,
      toolCallId: record.toolCallId ?? null,
      outcome: record.declinedWith ?? null,
      steer: steered,
      restart: job.askRestart === true,
      n,
    });
    return n;
  }

  function armStallTimer(job, key) {
    const timer = setInterval(() => {
      checkStall(job)
        .then(() => checkBudget(job))
        .then(() => checkLoopHealth(job))
        .catch((error) => log("warn", "stall", String(error?.message ?? error)));
    }, timings.checkMs);
    timer.unref?.();
    stallTimers.set(key, timer);
  }

  function disarmStallTimer(key) {
    const timer = stallTimers.get(key);
    if (timer) clearInterval(timer);
    stallTimers.delete(key);
  }

  function startProgress(job) {
    const existing = progressPromises.get(job.id);
    if (existing) return existing;
    const progressPromise = Promise.resolve(adapter.onProgress(ctxOf(job)))
      .then((progress) => {
        if (!progress) return null;
        job.progress = progress;
        job.updatedAt = isoNow();
        save();
        return progress;
      })
      .catch((error) => {
        log("warn", "progress", String(error?.message ?? error));
        return null;
      });
    progressPromises.set(job.id, progressPromise);
    void progressPromise;
    return progressPromise;
  }

  /** A fast turn can finish before `onProgress` resolves; wait for it before removing. */
  async function clearProgress(job) {
    const pending = progressPromises.get(job.id);
    if (pending) await pending.catch(() => null);
    progressPromises.delete(job.id);
    try {
      await adapter.onProgressDone(ctxOf(job));
    } catch (error) {
      log("warn", "progress-done", String(error?.message ?? error));
    }
    job.progress = null;
  }

  /** Waiting for the first content frame. The reaction is already set at accept; this only gates stall. */
  function markTurnWaiting(job) {
    job.waitingFirstFrame = true;
    job.turnWaitingAt = now();
    appendLog({ event: "turn_waiting", job: job.id, key: job.key, session: job.session });
  }

  /** Turn started: only updates activity. The reaction is set at accept and removed at settle. */
  async function markTurnStarted(job) {
    const wasWaiting = Boolean(job.waitingFirstFrame);
    job.waitingFirstFrame = false;
    job.turnStartedAt = now();
    if (wasWaiting) appendLog({ event: "turn_start", job: job.id, key: job.key, session: job.session });
    job.activity = { at: now(), open: job.activity?.open ?? null };
  }

  function clearTurnWaiting(job) {
    job.waitingFirstFrame = false;
    job.turnWaitingAt = null;
  }

  function spawnWorker(job, entry, inbound, prompt, full) {
    appendLog({ event: "dispatch", job: job.id, key: inbound.key, session: entry.session, full, mode: "rpc" });
    return runRpcJob(job, entry, inbound, prompt, full);
  }

  function isAnswerSegment(reason, text) {
    if (reason !== "stop" && reason !== "length") return false;
    return String(text ?? "").trim().length > 0;
  }

  async function sendAnswerSegment(job, segment, run) {
    const media = mediaFor({ answer: segment.text });
    const plan = planParts({ answer: media ? media.text : segment.text, parts: [], chunkLimit: adapter.chunkLimit, canEdit: false, media });
    try {
      let sent = 0;
      // The answer goes to the platform before the job records it (that is today's order);
      // whatever state the turn already decided on is on disk before the first frame.
      flush();
      for (const step of plan) {
        if (step.action === "skip") continue;
        if (step.kind === "media") await adapter.postMedia(sendContext(job), step.files);
        else await replyNow(job, step.text);
        sent += 1;
      }
      appendLog({ event: "answer-sent", job: job.id, key: job.key, index: segment.index, chars: segment.text.length, parts: sent });
      lastDeliveredText.set(job.key, segment.text);
    } catch (error) {
      run.undelivered.push(segment.text);
      appendLog({ event: "answer-failed", job: job.id, key: job.key, index: segment.index, error: String(error?.message ?? error) });
    }
  }

  async function deliverRoundMessage(job, segment, run, roundState) {
    const media = extractMedia(segment.text);
    const text = media.text.trim();
    const files = media.files;
    if (isQuietBody(text) && !files.length) {
      appendLog({ event: "answer-quiet", job: job.id, key: job.key, index: segment.index, chars: text.length });
      return;
    }
    if (roundState.posted) {
      const ctx = { channel: roundState.channel, replyTo: roundState.messageId, botId: botIdOfJob(job) };
      try {
        const sent = await adapter.reply(ctx, text);
        roundState.sent = true;
        if (files.length) await adapter.postMedia(ctx, files);
        job.parts = [...(job.parts ?? []), { i: (job.parts ?? []).length, messageId: sent?.messageId ?? null, hash: hashOf(text), sentAt: isoNow() }];
        appendLog({ event: "answer-sent", job: job.id, key: job.key, index: segment.index, chars: text.length, parts: 1 });
      } catch (error) {
        run.undelivered.push(segment.text);
        appendLog({ event: "answer-failed", job: job.id, key: job.key, index: segment.index, error: String(error?.message ?? error) });
      }
      return;
    }
    const loop = roundState.loop;
    let notice = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        notice = await notices.emit({
          head: roundTitle(loop, loop.round),
          text,
          group: LOOP_GROUP,
          botId: botIdOfJob(job),
        });
        break;
      } catch (error) {
        log("warn", "round-deliver", `attempt=${attempt}`, String(error?.message ?? error));
        job.deliveryAttempts = attempt;
        job.deliveryFailedAt = isoNow();
        if (attempt < MAX_DELIVERY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0));
      }
    }
    if (!notice) {
      run.undelivered.push(segment.text);
      appendLog({ event: "answer-failed", job: job.id, key: job.key, index: segment.index, error: "notice-failed" });
      return;
    }
    roundState.posted = true;
    roundState.sent = true;
    roundState.messageId = notice.messageId ? String(notice.messageId) : null;
    roundState.channel = notice.channel ? String(notice.channel) : null;
    job.noticeId = notice.id;
    job.parts = [{ i: 0, messageId: notice.messageId ?? null, hash: hashOf(text), sentAt: isoNow() }];
    const entry = state.convs[job.key];
    if (entry) {
      if (notice.messageId) entry.messageId = String(notice.messageId);
      if (notice.channel) entry.channel = String(notice.channel);
    }
    if (db && notice.messageId && loop) {
      attachRoundThread(db, { loopId: loop.id, round: loop.round, messageTs: notice.messageId, channel: job.inbound?.channel ?? null, at: now() });
    }
    persistJob(job);
    save();
    if (files.length) {
      const ctx = { channel: notice.channel ?? null, replyTo: notice.messageId ?? null, botId: botIdOfJob(job) };
      try {
        const posted = await adapter.postMedia(ctx, files);
        job.parts = [...job.parts, { i: 1, kind: "media", messageId: null, hash: mediaHash(files), sentAt: isoNow() }];
        if (posted?.degraded) {
          job.code = "E4001";
          appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
        }
      } catch (error) {
        log("warn", "round-media", job.id, String(error?.message ?? error));
        job.code = "E4001";
        appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
      }
    }
    appendLog({ event: "answer-sent", job: job.id, key: job.key, index: segment.index, chars: text.length, parts: 1 });
  }

  async function replyNow(job, text) {
    let failure = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        await adapter.reply(sendContext(job), text);
        return;
      } catch (error) {
        failure = error;
        if (!isRetryable(error)) break;
        if (attempt < MAX_DELIVERY_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0));
        }
      }
    }
    throw failure;
  }

  async function applyWorkerResult(
    job,
    entry,
    inbound,
    { code = null, raw = null, text = null, status, started, mode = "print", exit = 0, killed = false, delivered = false, handled = false },
  ) {
    disarmStallTimer(inbound.key);
    mapDelete(children, inbound.key);
    notes.delete(job.id);
    // A turn that was stopped on purpose still settles: its unfinished text must not be
    // posted as an answer, and the interrupted status must not be overwritten. Keep the
    // text for the record only.
    const record = String(text ?? raw ?? "");
    if (isFinished(job)) {
      if (record) job.raw = record;
      job.updatedAt = isoNow();
      save();
      appendLog({ event: "late-result-dropped", job: job.id, key: inbound.key, chars: record.length, status });
      runtimeInbounds.delete(job.id);
      return;
    }
    appendLog({
      event: "done",
      job: job.id,
      key: inbound.key,
      session: entry.session,
      code,
      exit,
      killed,
      elapsedMs: now() - started,
      mode,
      ...(handled ? { handled: true } : {}),
    });
    // A pi extension command answers through its own output; the round is simply done.
    if (handled) {
      await clearProgress(job);
      job.answer = null;
      job.status = "done";
      job.lease = null;
      job.updatedAt = isoNow();
      persistJob(job);
      save();
      appendLog({ event: "job-empty", job: job.id, key: inbound.key, quiet: false, handled: true });
      runtimeInbounds.delete(job.id);
      return;
    }
    // A terminated loop round has no result to deliver: it becomes one E5002 in the
    // system group, and the loop channel stays empty for that round.
    if (kindOf(job) === "loop" && code) {
      await clearProgress(job);
      job.answer = null;
      job.raw = record || job.raw || null;
      job.code = code;
      job.status = status;
      job.lease = null;
      job.loopOutput = null;
      job.loopRoundStatus = status;
      job.updatedAt = isoNow();
      persistJob(job);
      save();
      try {
        const at = now();
        await notices.emit({
          head: messageText(code, at),
          text: identifierLine(job),
          group: SYSTEM_GROUP,
          botId: botIdOfJob(job),
          at,
        });
      } catch (error) {
        log("warn", "round-terminated-notice", String(error?.message ?? error));
      }
      runtimeInbounds.delete(job.id);
      await finishRound(job);
      return;
    }
    job.answer = code ? replyText(code, now()) : text;
    job.raw = record || null;
    if (code) job.code = code;
    job.status = status;
    job.lease = null;
    job.updatedAt = isoNow();
    if (kindOf(job) === "loop") {
      job.loopOutput = text;
      job.loopRoundStatus = status;
    }
    save();
    if (roundTargetOf(job)) await settleRoundDelivery(job, delivered);
    else if (isConversationCategory(job)) await deliver(job);
    else await deliverRound(job);
    await dropReceipts(job);
    if (kindOf(job) === "loop") await finishRound(job);
    runtimeInbounds.delete(job.id);
  }

  function clearIdleTimer(key, job = null) {
    const timer = mapGet(idleTimers, key, job);
    if (timer) clearTimeout(timer);
    mapDelete(idleTimers, key, job);
  }

  function clearSyntheticBuffer(key) {
    const buf = syntheticBuffers.get(key);
    if (buf?.timer) clearTimeout(buf.timer);
    syntheticBuffers.delete(key);
  }

  function attachSessionDelivery(key, worker) {
    // One durable consumer per key. A pooled session gets a fresh facade on every acquire,
    // so drop the previous listener instead of stacking stale ones.
    const previous = sessionDelivery.get(key);
    if (previous?.worker === worker) return;
    previous?.off?.();
    const off = worker.onEvent((record) => {
      const current = sessionDelivery.get(key);
      if (!current || current.worker !== worker) return; // stale process
      // Wire traces for host auto-wake / orphan turns (no owning prompt job).
      if (record?.type === "acp_wire") {
        const { type: _t, ...fields } = record;
        if (!sessionJobHandlers.get(key) || syntheticBuffers.has(key) || fields.method === "session/request_permission") {
          appendLog({ event: "acp-wire", key, ...fields });
        }
        return;
      }
      if (record?.type === "agent_settled" && releaseWaiter(key)) setTimeout(drainInbox, 0);
      const handler = sessionJobHandlers.get(key);
      if (handler) {
        handler(record);
        return;
      }
      void handleSessionOrphanEvent(key, record).catch((error) => log("warn", "session-orphan", String(error?.message ?? error)));
    });
    sessionDelivery.set(key, { worker, off });
  }

  function rememberDeliveryCtx(key, inbound) {
    const entry = state.convs[key];
    if (!entry || !inbound) return;
    entry.deliveryCtx = {
      channel: inbound.channel ?? entry.channel ?? null,
      replyTo: inbound.replyTo ?? null,
      messageId: inbound.messageId ?? null,
      thread: inbound.thread ?? null,
      botId: inbound.botId ?? null,
      authorId: inbound.authorId ?? null,
      channelPost: inbound.channelPost ?? null,
    };
    if (inbound.channel) entry.channel = inbound.channel;
  }

  function deliveryInboundFor(key) {
    const entry = state.convs[key];
    const ctx = entry?.deliveryCtx ?? {};
    return {
      key,
      session: entry?.session ?? key,
      channel: ctx.channel ?? entry?.channel ?? null,
      replyTo: ctx.replyTo ?? null,
      messageId: ctx.messageId ?? null,
      thread: ctx.thread ?? null,
      botId: ctx.botId ?? null,
      authorId: ctx.authorId ?? null,
      channelPost: ctx.channelPost ?? null,
      text: "",
      rootText: entry?.rootText ?? "",
      dedupeId: `synthetic-${key}-${now()}`,
      kind: "conversation",
    };
  }

  function assistantTextOf(record) {
    const content = Array.isArray(record?.message?.content) ? record.message.content : [];
    return content
      .filter((part) => part && part.type === "text")
      .map((part) => part.text)
      .join("");
  }

  function syntheticJobFor(key) {
    const buf = syntheticBuffers.get(key);
    const job = buf?.jobId ? state.jobs[buf.jobId] : null;
    return job && !isFinished(job) ? job : null;
  }

  /**
   * An auto-wake turn opens an ephemeral conversation job on its first assistant text frame.
   * Owning state.convs[key].activeJob is what serialises the next user message behind it
   * (drainInbox refuses a busy key) and keeps the idle clock from closing the session.
   */
  function openSyntheticJob(key) {
    const existing = syntheticJobFor(key);
    if (existing) return existing;
    if (keyIsBusy(key)) return null;
    const inbound = deliveryInboundFor(key);
    const job = createJob(state, inbound, isoNow);
    job.ephemeral = true;
    job.status = "running";
    persistJob(job);
    job.instanceId = instanceId;
    const worker = mapGet(workers, key);
    job.lease = {
      pid: worker?.pid ?? null,
      startTicks: null,
      startedAt: now(),
      poolId: worker?.poolId ?? null,
      sessionId: worker?.acpSessionId ?? null,
      instanceId,
    };
    job.startedAt = now();
    job.updatedAt = isoNow();
    state.jobs[job.id] = job;
    const entry = state.convs[key] ?? { session: key, rootText: inbound.rootText, lastMsgTs: null, messageId: null, activeJob: null };
    entry.activeJob = job.id;
    state.convs[key] = entry;
    running.add(job.id);
    const buf = syntheticBuffers.get(key);
    if (buf) buf.deadline = buf.deadline ?? now() + timings.roundMaxMs;
    mapGet(workers, key)?.setWakeBusy?.(true);
    save();
    appendLog({ event: "synthetic-open", job: job.id, key });
    return job;
  }

  async function finishSyntheticJob(key) {
    const buf = syntheticBuffers.get(key);
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    syntheticBuffers.delete(key);
    const job = buf.jobId ? state.jobs[buf.jobId] : null;
    if (!job) return;
    const entry = state.convs[key];
    const text = String(buf.text ?? "").trim();
    const run = buf.run ?? { undelivered: [], sending: Promise.resolve(), index: 0 };
    try {
      await run.sending;
      if (!text && !run.index) {
        appendLog({ event: "answer-quiet", job: job.id, key, index: 1, chars: text.length });
        job.status = "done";
        job.noop = true;
      } else {
        if (text) {
          if (text === lastDeliveredText.get(key)) {
            appendLog({ event: "synthetic-duplicate", job: job.id, key, chars: text.length });
          }
          run.index += 1;
          await sendAnswerSegment(job, { index: run.index, text, stopReason: "stop" }, run);
        }
        if (run.undelivered.length) {
          job.answer = run.undelivered.join("\n\n");
          job.status = "failed";
          job.error = "synthetic-delivery";
        } else {
          job.status = "done";
          job.answer = text || null;
        }
      }
    } catch (error) {
      job.status = "failed";
      job.error = String(error?.message ?? error);
      appendLog({ event: "synthetic-failed", job: job.id, key, error: job.error });
    } finally {
      running.delete(job.id);
      mapGet(workers, key)?.setWakeBusy?.(false);
      if (entry?.activeJob === job.id) entry.activeJob = null;
      job.updatedAt = isoNow();
      job.elapsedMs = now() - (job.startedAt ?? now());
      persistJob(job);
      save();
      appendLog({ event: "synthetic-close", job: job.id, key, status: job.status });
      scheduleIdleClose(key);
      drainInbox();
    }
  }

  function armSyntheticSettle(key) {
    const buf = syntheticBuffers.get(key);
    if (!buf || !buf.jobId) return;
    if (buf.timer) clearTimeout(buf.timer);
    // An open tool pauses the silence timer, but roundMaxMs is a hard cap: an agent that
    // never sends a terminal must not hold state.convs[key].activeJob forever.
    const deadline = buf.deadline ?? now() + timings.roundMaxMs;
    buf.deadline = deadline;
    const delay = buf.openTool ? Math.max(1, deadline - now()) : syntheticSettleMs;
    buf.timer = setTimeout(() => {
      if (buf.openTool && now() < deadline) {
        armSyntheticSettle(key);
        return;
      }
      void finishSyntheticJob(key).catch((error) => log("warn", "synthetic-settle", String(error?.message ?? error)));
    }, delay);
    buf.timer.unref?.();
  }

  function markSyntheticTool(key, open) {
    const buf = syntheticBuffers.get(key);
    if (!buf) return; // no wake turn in flight yet
    buf.openTool = Boolean(open);
    syntheticBuffers.set(key, buf);
    if (buf.jobId) armSyntheticSettle(key);
  }

  async function handleSessionOrphanEvent(key, record) {
    const type = record?.type;
    if (type === "session_activity") {
      // Child-session frames: activity only, never text and never a delivery.
      if (syntheticBuffers.has(key)) armSyntheticSettle(key);
      return;
    }
    if (type === "tool_execution_start") {
      markSyntheticTool(key, true);
      return;
    }
    if (type === "tool_execution_end") {
      markSyntheticTool(key, false);
      return;
    }
    if (type === INTERACTION_REQUEST) {
      // An auto-wake turn has no job yet, so there is nothing to steer or bill: record it
      // and leave the tool result to tell the model. Silence here is what hid the first one.
      appendLog({
        event: "ask-declined",
        job: null,
        key,
        harness: null,
        method: record.method ?? null,
        toolCallId: record.toolCallId ?? null,
        outcome: record.declinedWith ?? null,
        steer: null,
        n: null,
      });
      return;
    }
    if (type === "message_update" && record.tool) {
      const status = String(record.tool?.status ?? record.tool?.toolCall?.status ?? "").toLowerCase();
      markSyntheticTool(key, !["completed", "failed", "cancelled", "canceled"].includes(status));
      return;
    }
    if (type === "agent_settled") {
      await finishSyntheticJob(key);
      return;
    }
    if (type === "message_end" && record.message?.role === "assistant") {
      const reason = record.message?.stopReason ?? null;
      const body = assistantTextOf(record);
      if (!isAnswerSegment(reason, body)) {
        // A tool boundary ends a message but not the turn. Substantial narration posts now
        // as its own message; short narration is dropped.
        if (reason === "toolUse") {
          const held = syntheticBuffers.get(key);
          if (held) held.text = "";
          if (String(body ?? "").trim().length < NARRATION_MIN_CHARS) return;
          const job = openSyntheticJob(key);
          if (!job) return;
          const buf = syntheticBuffers.get(key) ?? { text: "", timer: null, openTool: false };
          buf.jobId = job.id;
          buf.text = "";
          buf.run = buf.run ?? { undelivered: [], sending: Promise.resolve(), index: 0 };
          syntheticBuffers.set(key, buf);
          const run = buf.run;
          run.index += 1;
          const segment = { index: run.index, text: body, stopReason: reason };
          appendLog({ event: "answer-segment", job: job.id, key, index: segment.index, chars: body.length, stopReason: reason });
          run.sending = run.sending.then(() => sendAnswerSegment(job, segment, run));
          armSyntheticSettle(key);
        }
        return;
      }
      const job = openSyntheticJob(key);
      if (!job) return;
      const buf = syntheticBuffers.get(key) ?? { text: "", timer: null, openTool: false };
      buf.jobId = job.id;
      buf.text = body;
      buf.openTool = false;
      syntheticBuffers.set(key, buf);
      await finishSyntheticJob(key);
      return;
    }
    if (type === "turn_start" || type === "message_start") return;
    if (type !== "message_update") return;
    const text = assistantTextOf(record).trim();
    if (!text) return;
    // First assistant text frame of an unowned turn: this is the synthetic job's start.
    const job = openSyntheticJob(key);
    if (!job) return;
    const buf = syntheticBuffers.get(key) ?? { text: "", timer: null, openTool: false };
    buf.jobId = job.id;
    buf.text = text;
    buf.openTool = false;
    syntheticBuffers.set(key, buf);
    armSyntheticSettle(key);
  }

  function scheduleIdleClose(key) {
    clearIdleTimer(key);
    const timer = setTimeout(async () => {
      mapDelete(idleTimers, key);
      const probed = await probe(key).catch(() => ({ kind: "stale" }));
      if (probed.kind === "busy") return scheduleIdleClose(key);
      if (keyIsBusy(key)) return scheduleIdleClose(key);
      const worker = mapGet(workers, key);
      if (!worker) return;
      mapDelete(workers, key);
      mapDelete(children, key);
      const binding = mapGet(poolByKey, key);
      if (binding) {
        const pool = pools.get(binding.poolId);
        const closed = await pool?.closeSession(binding.sessionId);
        appendLog({
          event: "pool-slot-close",
          key,
          poolId: binding.poolId,
          sessionId: binding.sessionId,
          closed: Boolean(closed?.closed),
          supported: Boolean(closed?.supported),
        });
        mapDelete(poolByKey, key);
        sweepPoolAge();
      } else {
        worker.close().catch((error) => log("warn", "idle-close", String(error?.message ?? error)));
      }
      sessionDelivery.get(key)?.off?.();
      sessionDelivery.delete(key);
      sessionJobHandlers.delete(key);
      clearSyntheticBuffer(key);
    }, workerIdleMs);
    timer.unref?.();
    mapSet(idleTimers, key, timer);
  }

  function workerFactoryFor(kind) {
    if (deps.workerFactory) return deps.workerFactory;
    return createWorkerFactory({ kind });
  }

  function poolFactoryFor(kind) {
    return createPoolFactory({ kind });
  }

  function sweepPoolAge() {
    for (const [poolId, pool] of [...pools.entries()]) {
      if (pool.slots.size === 0) {
        pool.close().catch((error) => log("warn", "pool-close", String(error?.message ?? error)));
        pools.delete(poolId);
        continue;
      }
      if (now() - pool.openedAt > pool.maxAgeMs && !pool.busy()) {
        pools.delete(poolId);
        appendLog({ event: "pool-recycle", poolId, slots: pool.slots.size });
        pool.recycle().catch((error) => log("warn", "pool-recycle", String(error?.message ?? error)));
      }
    }
  }

  function findPoolWithSlot(kind, bin) {
    for (const pool of pools.values()) {
      // Same kind is not enough: two bots may run the same harness from different binaries.
      if (pool.kind !== kind || pool.bin !== bin) continue;
      if (pool.exited()) continue;
      if (pool.slots.size < pool.maxSessions) return pool;
    }
    return null;
  }

  /** The current round's row identity in the db: for the child process schedule, no longer injecting AGENT_RELAY_KEY. */
  function rowIdentityFor(job, key) {
    if (!db) return {};
    if (job?.targetRoundId != null) return { loopRoundId: Number(job.targetRoundId) };
    if (job?.loop) {
      const round = roundFor(db, job.loop.id, job.loop.round);
      if (round?.id != null) return { loopRoundId: Number(round.id) };
    }
    let conversationId = conversationIdForKey(db, key ?? job?.key);
    if (!conversationId && job) {
      conversationId = rememberConversation(db, job, { origin: job.noticeId ? "notice" : "user" })?.conversationId ?? null;
    }
    return conversationId != null ? { conversationId: Number(conversationId) } : {};
  }

  /**
   * The session handle the harness reports back: the in-memory projection and the table row must change together.
   * With a db it lands on conversations.agent_session_id or loop_rounds.agent_session_id;
   * changing only memory gets overwritten by loadState after a restart.
   * @returns {boolean} whether the in-memory handle was just rewritten (decides whether to log acp-session / pi-session)
   */
  function recordHarnessSession(key, sessionId) {
    if (!sessionId) return false;
    if (!state.convs[key]) state.convs[key] = { session: key };
    const changed = state.convs[key].harnessSessionId !== sessionId;
    if (changed) {
      state.convs[key].harnessSessionId = sessionId;
      save();
    }
    if (!db) return changed;
    const conversationId = conversationIdForKey(db, key);
    if (conversationId) {
      setAgentSession(db, conversationId, sessionId);
      return changed;
    }
    const parsed = parseRoundKey(key);
    const round = parsed ? roundFor(db, parsed.loopId, parsed.round) : null;
    if (round) setRoundAgentSession(db, round.id, sessionId);
    return changed;
  }

  function workerEnv(key, chain, botId, inbound, identity = {}) {
    const inherited = { ...process.env };
    for (const name of Object.keys(inherited)) {
      if (name.toLowerCase() === "path") delete inherited[name];
    }
    const env = {
      ...inherited,
      PATH: pathWith(ensureRelayShim({ configDir: config.configDir }), process.env.PATH),
      AGENT_RELAY_SELF_CHAIN: String(chain ?? 0),
      AGENT_RELAY_BOT: botId,
      ...(inbound?.channel ? { AGENT_RELAY_CHANNEL: String(inbound.channel) } : {}),
      ...(inbound?.replyTo ? { AGENT_RELAY_THREAD: String(inbound.replyTo) } : {}),
    };
    delete env.AGENT_RELAY_KEY;
    delete env.AGENT_RELAY_CONVERSATION_ID;
    delete env.AGENT_RELAY_LOOP_ROUND_ID;
    if (identity.loopRoundId != null) env.AGENT_RELAY_LOOP_ROUND_ID = String(identity.loopRoundId);
    else if (identity.conversationId != null) env.AGENT_RELAY_CONVERSATION_ID = String(identity.conversationId);
    return env;
  }

  async function acquirePooledSession(key, session, chain, inbound, kind, bin, resumeSessionId, job = null) {
    const existing = mapGet(poolByKey, key, job);
    if (existing) {
      const pool = pools.get(existing.poolId);
      if (pool && !pool.exited() && pool.slots.has(existing.sessionId)) {
        const worker = pool.sessionWorker(existing.sessionId, key);
        mapSet(workers, key, worker, job);
        mapSet(children, key, worker, job);
        attachSessionDelivery(key, worker);
        return worker;
      }
      mapDelete(poolByKey, key, job);
    }
    // Sweep before choosing: a pool this round is about to open must not be recycled
    // out from under the new session.
    sweepPoolAge();
    let pool = findPoolWithSlot(kind, bin);
    if (!pool) {
      pool = poolFactoryFor(kind)({
        bin,
        cwd: config.cwd,
        env: workerEnv(key, chain, inbound?.botId ?? botIdOfJob({ key, inbound }) ?? "pi", inbound, rowIdentityFor(job, key)),
        log,
        byKey: poolByKey,
        deps: { spawn, maxSessions: poolOpts.maxSessions, maxAgeMs: poolOpts.maxAgeMs },
      });
      pools.set(pool.id, pool);
      appendLog({ event: "acp-pool-spawn", poolId: pool.id, kind });
    }
    const opened = await pool.open({ resumeSessionId, key });
    const worker = pool.sessionWorker(opened.sessionId, key);
    mapSet(workers, key, worker, job);
    mapSet(children, key, worker, job);
    // pool.open still indexes by display key; mirror under the row slot when known
    const binding = mapGet(poolByKey, key) ?? mapGet(poolByKey, key, job);
    if (binding) mapSet(poolByKey, key, binding, job);
    attachSessionDelivery(key, worker);
    if (recordHarnessSession(key, opened.sessionId)) {
      appendLog({
        event: "acp-session",
        key,
        sessionId: opened.sessionId,
        poolId: opened.poolId,
        resumed: Boolean(resumeSessionId),
        kind,
      });
    }
    return worker;
  }

  async function acquireWorker(key, session, chain, inbound = null, job = null) {
    if (job) persistJob(job);
    clearIdleTimer(key, job);
    let worker = mapGet(workers, key, job);
    if (worker && !worker.exited()) return worker;
    if (worker) mapDelete(workers, key, job);
    const botId = inbound?.botId ?? botIdOfJob({ key, inbound }) ?? "pi";
    const bot = adapter.bots?.[botId];
    const bin = bot?.agent ?? adapter.piBin;
    const kind = workerKindFromBin(bin);
    // Unified for every harness: DB has an id → resume with it; otherwise pass nothing and
    // let the agent create one, then recordHarnessSession writes it back.
    const resumeSessionId = state.convs?.[key]?.harnessSessionId ?? null;

    if (poolOpts.enabled && isPoolableKind(kind) && !deps.workerFactory) {
      return acquirePooledSession(key, session, chain, inbound, kind, bin, resumeSessionId, job);
    }

    worker = workerFactoryFor(kind)({
      bin,
      session,
      cwd: config.cwd,
      env: workerEnv(key, chain, botId, inbound, rowIdentityFor(job, key)),
      log,
      deps: { spawn, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
      idleMs: workerIdleMs,
      ...(resumeSessionId ? { resumeSessionId } : {}),
    });
    mapSet(workers, key, worker, job);
    mapSet(children, key, worker, job);
    attachSessionDelivery(key, worker);
    const snapshot = await worker.state();
    // Every harness leaves its own handle here; afterwards only state answers "does this session have a harness session":
    // pi's id is set by relay (`--session-id <id ?? session>`); if pi reports back a different one, adopt it —
    // no more `switch_session` by path; the path is only for the watchdog reading jsonl.
    // With a db the handle must land on conversations / loop_rounds; changing only memory is lost after a restart.
    const reportedId = snapshot?.sessionId ?? null;
    if (reportedId && recordHarnessSession(key, reportedId)) {
      if (kind === "pi") {
        appendLog({
          event: reportedId === resumeSessionId ? "pi-session" : "pi-session-adopted",
          key,
          requested: resumeSessionId,
          reported: reportedId,
        });
      } else {
        appendLog({ event: "acp-session", key, sessionId: reportedId, resumed: Boolean(resumeSessionId), kind });
      }
    }
    // sessionFile is observational (omp still reports it); resume no longer depends on it.
    if (snapshot?.sessionFile && state.convs[key]?.harnessSessionFile !== snapshot.sessionFile) {
      if (!state.convs[key]) state.convs[key] = { session: key };
      state.convs[key].harnessSessionFile = snapshot.sessionFile;
      save();
      appendLog({
        event: kind === "omp" ? "omp-session" : "session-file",
        key,
        sessionFile: snapshot.sessionFile,
        resumed: Boolean(resumeSessionId),
        kind,
      });
    }
    return worker;
  }

  function runRpcJob(job, entry, inbound, prompt, full) {
    const key = inbound.key;
    const started = now();
    return (async () => {
      let worker;
      try {
        worker = await acquireWorker(key, entry.session, job.chain, inbound, job);
      } catch (error) {
        log("error", "rpc-handshake", String(error?.message ?? error));
        scheduleIdleClose(key);
        return applyWorkerResult(job, entry, inbound, {
          code: "E2001",
          raw: String(error?.message ?? error),
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      const run = { text: "", stopReason: null, segments: [], undelivered: [], sending: Promise.resolve(), index: 0 };
      const roundState = { loop: roundTargetOf(job), posted: false, sent: false, messageId: null, channel: null };
      if (roundState.loop) {
        const recorded = state.convs[key];
        roundState.posted = Boolean(recorded?.messageId);
        roundState.messageId = recorded?.messageId ? String(recorded.messageId) : null;
        roundState.channel = recorded?.channel ? String(recorded.channel) : null;
      }
      const deliverSegments = isConversationCategory(job) && !roundState.loop;
      let settle;
      let settled = new Promise((resolve) => (settle = resolve));
      clearSyntheticBuffer(key);
      rememberDeliveryCtx(key, inbound);
      const onJobEvent = (record) => {
        if (record.type === "agent_settled") {
          clearTurnWaiting(job);
          // The turn's shape at the moment it settled: how much of the answer the
          // harness actually put on the wire, and which path ended it. Without this
          // a silent round leaves nothing behind to tell "no frames" from "frames lost".
          appendLog({
            event: "turn-settled",
            job: job.id,
            key,
            stopReason: record.stopReason ?? null,
            via: record.via ?? null,
            promptId: record.promptId ?? null,
            chars: record.chars ?? run.text.length,
            segments: run.segments.length,
            emptyRetry: Boolean(job.emptyRetryAt),
          });
          settle({ aborted: Boolean(record.aborted) || job.status === "interrupted", stopReason: record.stopReason ?? null });
          return;
        }
        if (record.type === "turn_waiting") {
          markTurnWaiting(job);
          return;
        }
        if (record.type === "turn_start") {
          void markTurnStarted(job).catch((error) => log("warn", "turn-start", String(error?.message ?? error)));
          return;
        }
        if (record.type === INTERACTION_REQUEST) {
          void noteInteractionRequest(job, key, record).catch((error) => log("warn", "ask-declined", String(error?.message ?? error)));
          return;
        }
        if (record.type === "tool_execution_start") {
          if (job.waitingFirstFrame) void markTurnStarted(job).catch((error) => log("warn", "turn-start", String(error?.message ?? error)));
          job.activity = { at: now(), open: { name: record.toolName ?? null, startedAt: now(), declaredMs: null, callIds: [record.toolCallId].filter(Boolean), head: headOfArgs(record.args), tools: [] } };
          return;
        }
        if (record.type === "session_activity") {
          // Child-session frames count as progress for stall detection, not as answer text.
          job.activity = { at: now(), open: job.activity?.open ?? null };
          return;
        }
        if (record.type === "tool_execution_end") {
          job.activity = { at: now(), open: null };
          return;
        }
        if (record.type === "message_start" || record.type === "message_update" || record.type === "turn_end") {
          if (job.waitingFirstFrame && (record.type === "message_start" || record.type === "message_update")) {
            void markTurnStarted(job).catch((error) => log("warn", "turn-start", String(error?.message ?? error)));
          } else {
            job.activity = { at: now(), open: job.activity?.open ?? null };
          }
          return;
        }
        if (record.type === "message_end" && record.message?.role === "assistant") {
          const content = Array.isArray(record.message.content) ? record.message.content : [];
          const reason = record.message.stopReason ?? null;
          const text = content.filter((part) => part && part.type === "text").map((part) => part.text).join("");
          if (reason === "toolUse") {
            const substantial = String(text ?? "").trim().length >= NARRATION_MIN_CHARS;
            if (!substantial || !deliverSegments) return;
            run.index += 1;
            const segment = { index: run.index, text, stopReason: reason };
            run.segments.push(segment);
            appendLog({ event: "answer-segment", job: job.id, key: job.key, index: segment.index, chars: text.length, stopReason: reason });
            run.sending = run.sending.then(() => sendAnswerSegment(job, segment, run));
            return;
          }
          if (!isAnswerSegment(reason, text)) {
            if (reason) {
              run.text = text;
              run.stopReason = reason;
            }
            return;
          }
          run.text = text;
          run.stopReason = reason;
          run.index += 1;
          const segment = { index: run.index, text, stopReason: reason };
          run.segments.push(segment);
          appendLog({ event: "answer-segment", job: job.id, key: job.key, index: segment.index, chars: text.length, stopReason: reason });
          if (reason === "length") appendLog({ event: "answer-truncated", job: job.id, key: job.key, index: segment.index });
          if (deliverSegments) {
            run.sending = run.sending.then(() => sendAnswerSegment(job, segment, run));
            return;
          }
          if (roundState.loop) {
            run.sending = run.sending.then(() => deliverRoundMessage(job, segment, run, roundState));
          }
        }
      };
      sessionJobHandlers.set(key, onJobEvent);
      const offExit = worker.onExit(({ code, signal }) => settle({ exit: true, code, signal }));
      mapSet(children, key, worker);
      job.lease = {
        pid: worker.pid ?? null,
        startTicks: worker.pid ? readStartTicks(worker.pid) : null,
        startedAt: now(),
        poolId: worker.poolId ?? null,
        sessionId: worker.acpSessionId ?? null,
        instanceId,
      };
      job.startedAt = started;
      job.updatedAt = isoNow();
      save();
      armStallTimer(job, key);
      // One reaction per turn. Reply paths set it after the backlog guard; jobs created
      // outside those paths (loop, steer-resend, stall-restart, deferred retry, scheduled)
      // get it here. Do not set waitingFirstFrame here — only turn_waiting does.
      if (!progressPromises.has(job.id)) startProgress(job);

      let disposition = "started";
      try {
        disposition = await worker.prompt(expandAttachments({ prompt, attachments: inbound.attachments, includeText: false }));
      } catch (error) {
        if (isBusyError(error)) return deferJob(job);
        sessionJobHandlers.delete(key);
        offExit();
        scheduleIdleClose(key);
        const note = takeNote(job);
        if (note) return applyWorkerResult(job, entry, inbound, { code: note, status: "cancelled", started, mode: "rpc" });
        return applyWorkerResult(job, entry, inbound, {
          code: "E3001",
          raw: String(error?.message ?? error),
          status: "failed",
          started,
          mode: "rpc",
        });
      }

      let outcome = disposition === "handled" ? { handled: true } : await settled;
      await run.sending;
      // An ask cancelled the turn (see noteInteractionRequest). The round is not over: the
      // harness is idle now, and the note says who saw the question. Its answer is the round's.
      // A further ask in that answer cancels it again; `ASK_DECLINE_LIMIT` ends the loop.
      while (job.askRestart && !outcome.handled) {
        delete job.askRestart;
        job.updatedAt = isoNow();
        save();
        run.text = "";
        run.stopReason = null;
        run.segments = [];
        run.index = 0;
        run.undelivered = [];
        settled = new Promise((resolve) => (settle = resolve));
        try {
          await worker.prompt({ text: prompts.message("ask-unavailable.md") });
          outcome = await settled;
          await run.sending;
        } catch (error) {
          log("warn", "ask-restart", String(error?.message ?? error));
          break;
        }
      }
      // A terminal that arrives with zero content frames means the harness finished the
      // round without putting a single character on the wire. That is not a model choosing
      // silence (that is NOOP, and NOOP is text); it is a lost answer. Ask once more before
      // billing the round as an empty one — the harness keeps its session, so "again" is cheap.
      // A spent quota is the exception: the reason is on the settled record, and asking
      // again only buys the same refusal.
      if (isEmptyTurn(run, outcome, worker) && mayRetryEmpty(job) && (run.stopReason ?? outcome.stopReason) !== NO_QUOTA_STOP) {
        const skip = (reason, extra = {}) =>
          appendLog({ event: "empty-retry-skipped", job: job.id, key, reason, ...extra });
        let retry = false;
        if (state.convs[key]?.activeJob !== job.id) {
          skip("not-owner");
        } else {
          const probed = await probe(key);
          if (probed.kind !== "idle") {
            skip(probed.kind);
          } else if (probed.pending > 0) {
            skip("pending", { pending: probed.pending });
          } else {
            retry = true;
          }
        }
        if (retry) {
          job.emptyRetryAt = isoNow();
          job.updatedAt = job.emptyRetryAt;
          save();
          appendLog({ event: "empty-retry", job: job.id, key, stopReason: run.stopReason ?? null });
          run.text = "";
          run.stopReason = null;
          run.segments = [];
          run.index = 0;
          run.undelivered = [];
          settled = new Promise((resolve) => (settle = resolve));
          try {
            await worker.prompt({ text: prompts.message("empty-retry.md") });
            outcome = await settled;
            await run.sending;
          } catch (error) {
            log("warn", "empty-retry", String(error?.message ?? error));
          }
        }
      }
      // Drop the job handler but keep the durable session delivery listener for auto-wake.
      sessionJobHandlers.delete(key);
      offExit();
      scheduleIdleClose(key);
      const note = takeNote(job);
      await drainUnconsumedSteers(job, worker);
      // Why the harness stopped lives on the settled record, not always on a frame: a
      // turn that died before its first frame never wrote a stopReason into the run.
      const stopReason = run.stopReason ?? outcome.stopReason ?? null;
      if (note) return applyWorkerResult(job, entry, inbound, { code: note, status: "cancelled", started, mode: "rpc" });
      if (outcome.handled) return applyWorkerResult(job, entry, inbound, { status: "answered", started, mode: "rpc", handled: true });
      if (outcome.exit) {
        const tail = worker.stderrTail().trim().split("\n").slice(-10).join("\n");
        return applyWorkerResult(job, entry, inbound, { code: "E2002", raw: tail || null, status: "failed", started, mode: "rpc", exit: outcome.code ?? null, killed: true });
      }
      const pendingAnswer = run.undelivered.join("\n\n");
      const deliveredSegments = deliverSegments && run.segments.length > 0;
      const roundPosted = roundState.posted;
      const roundSent = roundState.sent;
      if (outcome.aborted || stopReason === "error") {
        if (pendingAnswer) {
          return applyWorkerResult(job, entry, inbound, { text: pendingAnswer, status: "failed", started, mode: "rpc", delivered: deliveredSegments });
        }
        // What was already delivered is not followed by a code; a turn that produced
        // nothing at all ends with E3001 and keeps the reason in job.raw.
        if (deliveredSegments || roundSent) {
          return applyWorkerResult(job, entry, inbound, { text: roundSent ? run.text : null, status: "failed", started, mode: "rpc", delivered: true });
        }
        return applyWorkerResult(job, entry, inbound, {
          code: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          raw: run.text || `stop=${stopReason ?? "aborted"}`,
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      if (pendingAnswer) return applyWorkerResult(job, entry, inbound, { text: pendingAnswer, status: "answered", started, mode: "rpc" });
      if (deliveredSegments) return applyWorkerResult(job, entry, inbound, { text: null, status: "answered", started, mode: "rpc", delivered: true });
      if (!run.text) {
        // A loop round with nothing to say is a quiet round, not a failure. A harness that
        // spent its quota is not quiet though: it is a failed round, and three of them pause
        // the loop instead of burning schedule slots in silence.
        if (kindOf(job) === "loop" && stopReason !== NO_QUOTA_STOP) return applyWorkerResult(job, entry, inbound, { text: "", status: "answered", started, mode: "rpc" });
        return applyWorkerResult(job, entry, inbound, {
          code: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          raw: `stop=${stopReason ?? "stop"}`,
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      if (roundPosted) return applyWorkerResult(job, entry, inbound, { text: run.text, status: "answered", started, mode: "rpc", delivered: true });
      return applyWorkerResult(job, entry, inbound, { text: run.text, status: "answered", started, mode: "rpc" });
    })();
  }

  function isBusyError(error) {
    return /already processing|rpc-timeout prompt/i.test(String(error?.message ?? error));
  }

  // The one stop reason that is not "this answer got lost": the harness's account has
  // run out of quota, so no retry and no rephrase can produce a round. It gets its own
  // code and its own sentence, because the person has to go fix a bill, not resend.
  const NO_QUOTA_STOP = "rate_limit";

  /**
   * A round that ended with nothing on the wire: no segments, no text, and no stop of its own.
   * A dead harness is excluded — its session is gone, so "say that again" has nobody to reach.
   */
  function isEmptyTurn(run, outcome, worker) {
    return (
      !outcome.handled &&
      !outcome.exit &&
      !outcome.aborted &&
      !worker?.exited?.() &&
      !run.text &&
      run.segments.length === 0
    );
  }

  /**
   * Every conversation-category turn is retried, once per job. A loop round with nothing to
   * say is a quiet round by contract; an aborted round is a person pressing stop.
   */
  function mayRetryEmpty(job) {
    return isConversationCategory(job) && !job.emptyRetryAt;
  }

  // A harness that says "still processing" never costs the message: the job goes back
  // to queued, retries after a backoff, and produces no conversation text at all.
  function deferJob(job) {
    job.status = "queued";
    delete job.waitFor;
    job.attempts = Number(job.attempts ?? 0) + 1;
    job.retryAt = isoAt(now() + DEFER_RETRY_MS);
    persistJob(job);
    job.lease = null;
    job.updatedAt = isoNow();
    if (state.convs[job.key]?.activeJob === job.id) state.convs[job.key].activeJob = null;
    if (!state.inbox.includes(job.id)) state.inbox.push(job.id);
    save();
    appendLog({ event: "deferred", job: job.id, key: job.key, attempts: job.attempts, retryAt: job.retryAt });
    setTimeout(drainInbox, DEFER_RETRY_MS).unref?.();
    return job;
  }

  async function drainUnconsumedSteers(job, worker) {
    // The rows are the record: a restart rebuilds memory from them, so "was this
    // interjection taken?" is asked of the database, not of a list this process happens to hold.
    const pending = db ? pendingSteers(db, job.id) : (job.steers ?? []).filter((steer) => !steer.consumed);
    if (!pending.length) return;
    const markTaken = () => {
      if (db) consumeSteers(db, job.id, pending.map((steer) => steer.seq));
      for (const steer of job.steers ?? []) steer.consumed = true;
      save();
    };
    let snapshot = null;
    try {
      snapshot = await worker.state();
    } catch (error) {
      log("warn", "steer-state", String(error?.message ?? error));
    }
    if (!snapshot || !snapshot.pendingMessageCount) {
      markTaken();
      return;
    }
    try {
      await worker.command("clear_queue");
    } catch (error) {
      log("warn", "steer-clear", String(error?.message ?? error));
    }
    markTaken();
    await dropReceipts(job);
    const text = pending.map((steer) => steer.text).filter(Boolean).join("\n\n");
    const messageId = pending.map((steer) => steer.messageId).filter(Boolean).at(-1) ?? job.inbound?.messageId ?? null;
    save();
    if (!text) return;
    const inbound = {
      ...job.inbound,
      key: job.key,
      session: job.session,
      noticeId: null,
      dedupeId: `steer-resend-${job.id}-${pending.length}`,
      text,
      rootText: job.inbound?.rootText ?? text,
      messageId,
      attachments: [],
    };
    const next = createJob(state, inbound, isoNow);
    next.auto = "steer-resend";
    state.jobs[next.id] = next;
    state.inbox.push(next.id);
    state.seen[inbound.dedupeId] = next.id;
    save();
    appendLog({ event: "steer-resend", job: next.id, from: job.id, key: job.key });
    drainInbox();
  }

  function describeDeliveryFailure(error) {
    const message = String(error?.message ?? error ?? "reply-failed");
    return error?.code && !message.includes(String(error.code)) ? `${error.code}: ${message}` : message;
  }

  function mediaFor(job) {
    const media = extractMedia(job.answer ?? "");
    return media.files.length || media.invalid.length ? media : null;
  }

  function conversationTarget(key) {
    if (!key) return null;
    const entry = state.convs[key];
    if (entry?.messageId) return { messageId: String(entry.messageId), channel: entry.channel ?? null };
    const noticePrefix = "notice-";
    if (String(key).startsWith(noticePrefix)) {
      const messageId = state.notices?.[String(key).slice(noticePrefix.length)]?.messageId;
      if (messageId) return { messageId: String(messageId), channel: entry?.channel ?? null };
    }
    return null;
  }

  function deliveryTarget(job) {
    const bound = job.inbound?.boundKey;
    if (!bound) return job.inbound?.replyTo ?? null;
    const recorded = conversationTarget(bound);
    if (recorded) return recorded.messageId;
    return adapter.resolveThread(bound);
  }

  function sendContext(job) {
    const ctx = ctxOf(job);
    const bound = job.inbound?.boundKey ? conversationTarget(job.inbound.boundKey) : null;
    return {
      ...ctx,
      channel: ctx.channel ?? bound?.channel ?? state.convs?.[job.key]?.channel ?? null,
      replyTo: ctx.replyTo ?? deliveryTarget(job),
    };
  }

  async function deliverParts(job) {
    const media = mediaFor(job);
    if (job.answer == null && !media) return;
    const plan = planParts({ answer: media ? media.text : job.answer ?? "", parts: job.parts, chunkLimit: adapter.chunkLimit, canEdit: true, media });
    for (const step of plan) {
      if (step.action === "skip") continue;
      // Before any part touches the platform, the state that decided it is on disk — and
      // after the previous part was recorded, that record is on disk too.
      flush();
      try {
        if (step.action === "locate-or-send") {
          const located = await adapter.locateReply(sendContext(job), { text: step.text, since: step.since });
          if (located) {
            job.parts = [...job.parts.filter((part) => part.i !== step.i), { i: step.i, messageId: String(located), hash: hashOf(step.text), sentAt: isoNow(), located: true }];
            job.updatedAt = isoNow();
            save();
            appendLog({ event: "delivery-located", job: job.id, key: job.key, part: step.i, messageId: String(located) });
            continue;
          }
          appendLog({ event: "delivery-locate-missed", job: job.id, key: job.key, part: step.i });
        }
        if (step.kind === "media") {
          const posted = await adapter.postMedia(sendContext(job), step.files);
          job.parts = [...job.parts.filter((part) => part.i !== step.i), { i: step.i, kind: "media", messageId: null, hash: step.hash, sentAt: isoNow() }];
          if (posted?.degraded) {
            // The adapter already put the note in the thread; the log names what was lost.
            job.code = "E4001";
            appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
          }
        } else if (step.action === "edit") {
          const ok = await adapter.edit(sendContext(job), step.messageId, step.text);
          if (!ok) {
            log("warn", "edit-skip", job.id, step.i);
            continue;
          }
          job.parts = [...job.parts.filter((part) => part.i !== step.i), { i: step.i, messageId: step.messageId, hash: hashOf(step.text), sentAt: isoNow() }];
        } else {
          const sent = await adapter.reply(sendContext(job), step.text);
          if (!sent?.messageId) throw deliveryError("reply returned no messageId", { code: "no-message-id" });
          job.parts = [...job.parts.filter((part) => part.i !== step.i), { i: step.i, messageId: String(sent.messageId), hash: hashOf(step.text), sentAt: isoNow() }];
        }
        job.updatedAt = isoNow();
        save();
      } catch (error) {
        job.parts = [
          ...job.parts.filter((part) => part.i !== step.i),
          { i: step.i, messageId: null, hash: hashOf(step.text ?? ""), sentAt: isoNow(), uncertainSince: job.parts.find((part) => part.i === step.i)?.uncertainSince ?? now() },
        ];
        save();
        log("error", "reply", String(error?.message ?? error));
        throw error;
      }
    }
    return true;
  }

  async function deliver(job) {
    let failure = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        await deliverParts(job);
        failure = null;
        if (attempt > 1) appendLog({ event: "delivery-retried", job: job.id, key: job.key, attempts: attempt - 1 });
        break;
      } catch (error) {
        failure = error;
        job.deliveryAttempts = (job.deliveryAttempts ?? 0) + 1;
        job.deliveryFailedAt = job.deliveryFailedAt ?? isoNow();
        job.deliveryError = describeDeliveryFailure(error);
        save();
        appendLog({ event: "delivery-failed", code: "E4001", job: job.id, key: job.key, attempt, part: uncertainPartOf(job), scope: deliveryScope(job), retryable: isRetryable(error), error: String(error?.message ?? error) });
        if (!isRetryable(error)) break;
        if (attempt < MAX_DELIVERY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0));
      }
    }
    const failed = Boolean(failure);
    if (!failed) {
      job.deliveryAttempts = 0;
      job.deliveryFailedAt = undefined;
      job.deliveryError = undefined;
      job.deliveryRetryAt = undefined;
    }
    await clearProgress(job);
    if (failed && job.status === "answered") {
      const windowLeft = deliveryRetryWindowLeft(job);
      if (isRetryable(failure) && windowLeft > 0) {
        job.status = "retrying";
        job.deliveryRetryAt = isoAt(now() + Math.min(retryPolicy(job).intervalMs, windowLeft));
        appendLog({ event: "delivery-retry-scheduled", job: job.id, key: job.key, at: job.deliveryRetryAt });
      } else {
        job.status = "failed";
        job.error = "reply-failed";
        await announceUndelivered(job);
      }
    } else if (!failed && job.status === "answered") {
      job.status = "done";
      job.answer = undefined;
    }
    job.updatedAt = isoNow();
    persistJob(job);
    save();
    return job.status;
  }

  function uncertainPartOf(job) {
    const uncertain = (job.parts ?? []).filter((part) => part.uncertainSince);
    return uncertain.length ? Math.max(...uncertain.map((part) => part.i)) : null;
  }

  // What is still missing: the reply body, its attachments, or both. Read from the same
  // plan the delivery runs, so the notice can never disagree with the attempt.
  function missingParts(job) {
    if (job.answer == null) return [];
    const media = mediaFor(job);
    // The same input deliverParts uses: with an attachment the text is the stripped body,
    // otherwise the chunk hashes would never match and every part would look missing.
    const steps = planParts({
      answer: media ? media.text : job.answer,
      parts: job.parts ?? [],
      chunkLimit: adapter.chunkLimit,
      canEdit: true,
      media,
    });
    const kinds = new Set();
    for (const step of steps) {
      if (step.action === "skip") continue;
      kinds.add(step.kind === "media" ? "media" : "text");
    }
    return [...kinds];
  }

  // An attachment that fails is an upload that failed, not a connection that blipped: give
  // it a longer, slower window than the body, which is cheap to re-send.
  function retryPolicy(job) {
    const missing = missingParts(job);
    const mediaOnly = missing.length === 1 && missing[0] === "media";
    return mediaOnly
      ? { windowMs: MEDIA_RETRY_WINDOW_MS, intervalMs: MEDIA_RETRY_INTERVAL_MS }
      : { windowMs: DELIVERY_RETRY_WINDOW_MS, intervalMs: DELIVERY_RETRY_INTERVAL_MS };
  }

  function deliveryRetryWindowLeft(job) {
    const firstFailedAt = Date.parse(job.deliveryFailedAt ?? "");
    if (!Number.isFinite(firstFailedAt)) return 0;
    return retryPolicy(job).windowMs - (now() - firstFailedAt);
  }

  // E4001 goes into the conversation first; only a thread that cannot be reached
  // at all falls back to the system group.
  async function postUndelivered(job) {
    const at = now();
    const text = replyText("E4001", at);
    try {
      flush();
      const sent = await adapter.reply(sendContext(job), text);
      if (!sent?.messageId) throw deliveryError("reply returned no messageId", { code: "no-message-id" });
      job.code = "E4001";
      return "thread";
    } catch (error) {
      log("warn", "e4001-thread", String(error?.message ?? error));
      try {
        await notices.emit({ head: messageText("E4001", at), group: SYSTEM_GROUP, botId: botIdOfJob(job), at });
        job.code = "E4001";
        return "system";
      } catch (noticeError) {
        log("warn", "e4001-system", String(noticeError?.message ?? noticeError));
        job.code = "E4001";
        return "none";
      }
    }
  }

  function deliveryScope(job) {
    const missing = missingParts(job);
    if (missing.includes("media") && missing.includes("text")) return "both";
    return missing[0] ?? "text";
  }

  async function announceUndelivered(job) {
    const missing = missingParts(job);
    if (!missing.length) {
      appendLog({ event: "delivery-gave-up", code: "E4001", job: job.id, key: job.key, scope: "none", landed: "none", note: "nothing-missing" });
      return;
    }
    const landed = await postUndelivered(job);
    appendLog({ event: "delivery-gave-up", code: "E4001", job: job.id, key: job.key, scope: deliveryScope(job), landed, error: job.deliveryError ?? null });
  }

  function startJob(job) {
    const entry = state.convs[job.key] ?? { session: job.session, rootText: job.inbound.rootText, lastMsgTs: null, messageId: null, activeJob: null };
    entry.channel = job.inbound.channel ?? entry.channel ?? null;
    entry.activeJob = job.id;
    state.convs[job.key] = entry;
    job.status = "running";
    persistJob(job);
    job.instanceId = instanceId;
    delete job.retryAt;
    job.lease = { pid: null, startTicks: null, startedAt: now() };
    job.updatedAt = isoNow();
    running.add(job.id);
    save();
    execute(job, entry)
      .catch((error) => {
        log("error", "execute", String(error?.message ?? error));
        job.status = "failed";
        job.error = String(error?.message ?? error);
        persistJob(job);
      })
      .finally(async () => {
        running.delete(job.id);
        job.elapsedMs = now() - roundStartedAt(job);
        if (entry.activeJob === job.id) entry.activeJob = null;
        await dropReceipts(job);
        job.updatedAt = isoNow();
        runtimeInbounds.delete(job.id);
        save();
        // The turn is over: its outcome must be on disk before the next turn, a CLI read,
        // or a restart can look at it.
        flush();
        drainInbox();
      });
  }

  async function probe(key) {
    const worker = mapGet(workers, key);
    if (!worker || worker.exited()) return { kind: "absent" };
    let snapshot = null;
    try {
      snapshot = await worker.state({ timeoutMs: PROBE_TIMEOUT_MS });
    } catch {
      snapshot = null;
    }
    if (!snapshot) return { kind: "stale" };
    if (snapshot.isStreaming) return { kind: "busy" };
    return { kind: "idle", pending: Number(snapshot.pendingMessageCount ?? 0) };
  }

  function releaseWaiter(key) {
    let touched = false;
    for (const job of Object.values(state.jobs ?? {})) {
      if (!job || job.waitFor !== "settled" || job.key !== key) continue;
      delete job.waitFor;
      job.updatedAt = isoNow();
      persistJob(job);
      touched = true;
    }
    if (!touched) return false;
    save();
    return true;
  }

  function allowsJoin(inbound) {
    const kind = kindOf({ kind: inbound.kind });
    return kind === "conversation" || kind === "wake";
  }

  /**
   * With a db and the job/row has an address, decide busy by row; otherwise fall back to activeJob on the display key (the no-db unit-test path).
   */
  function keyIsBusy(key, job = null) {
    // When asking "is this key still held by someone", the asking row itself does not count as holding it: a delivery retry is this row
    // waiting on itself, and counting itself as busy would mean the retry never happens.
    const excludeJobId = job ? Number(String(job.id ?? "").replace(/^job-/, "")) : null;
    if (db) {
      const address = addressOfJob(job) ?? (job?.key || key ? addressOfJob({
        conversationId: conversationIdForKey(db, job?.key ?? key),
        targetRoundId: (() => {
          const parsed = parseRoundKey(job?.key ?? key);
          const round = parsed ? roundFor(db, parsed.loopId, parsed.round) : null;
          return round?.id ?? null;
        })(),
      }) : null);
      if (address) return addressBusy(db, address, { excludeJobId });
    }
    const activeId = state.convs[key]?.activeJob;
    if (!activeId) return false;
    const holder = state.jobs[activeId];
    return Boolean(holder) && !isFinished(holder) && holder.id !== job?.id;
  }

  function drainInbox() {
    while (running.size < adapter.maxWorkers) {
      // With a db the queue is the rows with status='queued': ordered by most recent enqueue, skipping busy keys and retries not yet due
      if (db) {
        // The db's queued rows come first; rounds without a row (synthetic rounds, arbitrary keys) are still only in the memory queue and must not be lost
        const ids = queuedJobs(db, now()).map((row) => `job-${row.id}`);
        for (const id of state.inbox) if (!ids.includes(id)) ids.push(id);
        const pick = ids.find((id) => {
          const job = state.jobs[id];
          if (!job || job.status !== "queued") return false;
          if (job.waitFor === "settled") return false;
          const retryAt = Date.parse(job.retryAt ?? "");
          if (Number.isFinite(retryAt) && retryAt > now()) return false;
          return !keyIsBusy(job.key, job);
        });
        if (!pick) return;
        state.inbox = state.inbox.filter((entry) => entry !== pick);
        startJob(state.jobs[pick]);
        continue;
      }
      const index = state.inbox.findIndex((id) => {
        const job = state.jobs[id];
        if (!job || job.status !== "queued") return false;
        if (job.waitFor === "settled") return false;
        const retryAt = Date.parse(job.retryAt ?? "");
        if (Number.isFinite(retryAt) && retryAt > now()) return false;
        return !keyIsBusy(job.key, job);
      });
      if (index < 0) return;
      const [jobId] = state.inbox.splice(index, 1);
      startJob(state.jobs[jobId]);
    }
  }

  async function interrupt(job, { notice = true } = {}) {
    if (!job.noticeSent && isScheduled(job)) {
      job.noticeSent = true;
    }
    if (notice && !job.noticeSent && !job.ephemeral) {
      const at = now();
      const code = terminationCode(job);
      try {
        flush();
        if (kindOf(job) === "loop") {
          await notices.emit({ head: messageText(code, at), text: identifierLine(job), group: SYSTEM_GROUP, botId: botIdOfJob(job), at });
        } else {
          await adapter.reply(sendContext(job), replyText(code, at));
        }
        job.code = code;
      } catch (error) {
        log("error", kindOf(job) === "loop" ? "round-terminated-notice" : "interrupt-reply", String(error?.message ?? error));
      }
      job.noticeSent = true;
    }
    await clearProgress(job);
    clearTurnWaiting(job);
    clearSyntheticBuffer(job.key);
    if (job.ephemeral) {
      running.delete(job.id);
      mapGet(workers, job.key)?.setWakeBusy?.(false);
      const entry = state.convs[job.key];
      if (entry?.activeJob === job.id) entry.activeJob = null;
    }
    await dropReceipts(job);
    job.status = isScheduled(job) ? "cancelled" : "interrupted";
    job.error = isScheduled(job) ? "interrupted" : job.error;
    job.lease = null;
    job.answer = undefined;
    job.progress = null;
    job.updatedAt = isoNow();
    persistJob(job);
    save();
    appendLog({ event: "interrupted", job: job.id, key: job.key });
  }

  async function recover() {
    migrateScheduledPrompts();
    let touched = 0;
    for (const loop of Object.values(state.loops ?? {})) {
      if (loop?.state !== "deleted" || loopBusy(loop.id)) continue;
      purgeLoopEverywhere(loop.id);
    }
    /** Orphan pooled process pids — SIGTERM once after jobs are interrupted (C-7 / AC-10). */
    const orphanPoolPids = new Set();
    /** Jobs cut down by this boot: resume with `<developer kind="restart">`, no interrupt notice. */
    const resumeAfter = [];
    for (const job of Object.values(state.jobs)) {
      try {
        if (isFinished(job) || job.status === "interrupted") {
          if (state.inbox.includes(job.id)) state.inbox = state.inbox.filter((id) => id !== job.id);
          // A job finished in a crash window leaves its progress mark and its steer receipts on
          // messages no later turn touches; this start is the last chance to take them off.
          if (job.progress || (job.receipts ?? []).length) {
            if (job.progress) {
              try {
                await adapter.onProgressDone(ctxOf(job));
              } catch (error) {
                log("warn", "progress-done", String(error?.message ?? error));
              }
              job.progress = null;
            }
            await dropReceipts(job);
            touched += 1;
          }
          continue;
        }
        if (job.instanceId === instanceId) continue;
        const action = nextAction(job, { canEdit: true, chunkLimit: adapter.chunkLimit, media: mediaFor(job), readStartTicks, probeAlive });
        if (action.type === "none") continue;
        if (action.type === "rerun") {
          if (!state.inbox.includes(job.id)) state.inbox.push(job.id);
          touched += 1;
          continue;
        }
        if (action.type === "interrupt-pooled") {
          // Do not kill shared pid per job; collect once for orphan SIGTERM.
          if (action.pid) orphanPoolPids.add(action.pid);
          await interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "reap-then-interrupt") {
          await reapWorker(action.pid);
          await interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "interrupt") {
          await interrupt(job, { notice: false });
          resumeAfter.push(job);
          touched += 1;
          continue;
        }
        if (action.type === "resend") {
          await deliver(job);
          touched += 1;
          continue;
        }
        if (action.type === "retry-delivery") {
          job.status = "answered";
          await deliver(job);
          touched += 1;
          continue;
        }
        job.answer = undefined;
        job.progress = null;
        touched += 1;
      } catch (error) {
        log("error", "recover-job", job.id, String(error?.message ?? error));
      }
    }
    for (const pid of orphanPoolPids) {
      try {
        kill(-pid, "SIGTERM");
        appendLog({ event: "orphan-pool-term", pid });
      } catch {
        try {
          kill(pid, "SIGTERM");
        } catch {}
      }
    }
    // One successor per key: a crash window can leave several rows, but only the latest
    // session continues — older interrupted rounds stay interrupted.
    const resumedKeys = new Set();
    for (const job of resumeAfter.slice().reverse()) {
      const key = String(job.key ?? "");
      if (!key || resumedKeys.has(key)) continue;
      resumedKeys.add(key);
      try {
        const next = spawnSuccessor(job, key, "");
        next.auto = "boot-resume";
        appendLog({ event: "boot-resume", job: next.id, from: job.id, key });
        touched += 1;
      } catch (error) {
        log("error", "boot-resume", job.id, String(error?.message ?? error));
      }
    }
    pauseLegacySchedules();
    if (touched) save();
    drainInbox();
    return touched;
  }

  function pauseLegacySchedules() {
    const legacy = Object.values(state.loops ?? {}).filter((loop) => loop && loop.state === "armed" && !String(loop.cron ?? "").trim());
    if (!legacy.length) return 0;
    for (const loop of legacy) {
      loop.state = "paused";
      const at = now();
      notices
        .emit({ head: messageText("N2001", at), text: loop.id, group: SYSTEM_GROUP, at })
        .catch((error) => log("warn", "legacy-schedule-notice", String(error?.message ?? error)));
    }
    save();
    log("warn", "legacy-schedule-paused", legacy.map((loop) => loop.id).join(","));
    return legacy.length;
  }

  // A restart that was asked for and never denied ends here, on the next start — even
  // when no boot notice is posted (the boot id survives a service restart, so N1001
  // only fires after a reboot; the slot must close either way, and N1002 is the
  // success receipt for a requested restart).
  async function closeRestartSlot() {
    const req = state.restart;
    if (!req || req.status !== "stopping") return null;
    req.status = "done";
    req.completedAt = isoNow();
    const waitedMs = Number(req.waitedMs ?? 0);
    const finished = Number(req.finishedJobs ?? 0);
    appendLog({ event: "restart-done", request: req.seq, waitedMs, finished });
    save();
    const at = now();
    const parts = [`request ${req.seq}`, `waited ${Math.round(waitedMs / 1000)}s`, `finished ${finished}`];
    if (String(req.reason ?? "").trim()) parts.push(`reason ${String(req.reason).trim()}`);
    try {
      await notices.emit({ head: messageText("N1002", at), text: parts.join(" · "), group: SYSTEM_GROUP, at });
    } catch (error) {
      log("warn", "restart-done-notice", String(error?.message ?? error));
    }
    return req;
  }

  async function onReady() {
    await closeRestartSlot();
    if (adapter.bootNotice === false) return false;
    const bootId = readBootIdImpl();
    if (!bootId) {
      log("warn", "boot-notice", "no-boot-id");
      return false;
    }
    if (!shouldAnnounceBoot(state.meta.bootNotice?.bootId, bootId)) return false;
    const at = now();
    try {
      const notice = await notices.emit({ head: messageText("N1001", at), group: SYSTEM_GROUP, at });
      state.meta.bootNotice = { bootId, at: isoAt(at), noticeId: notice.id };
      save();
      log("info", "boot-notice", bootId, notice.id);
      return true;
    } catch (error) {
      log("error", "boot-notice", String(error?.message ?? error));
      return false;
    }
  }

  function acceptJob(inbound, { notice = null } = {}) {
    const job = createJob(state, inbound, isoNow);
    state.jobs[job.id] = job;
    state.inbox.push(job.id);
    state.seen[inbound.dedupeId] = job.id;
    const entry = state.convs[job.key] ?? { session: job.session, rootText: job.inbound.rootText, lastMsgTs: null, messageId: null, activeJob: null };
    if (!entry.activeJob) entry.activeJob = null;
    entry.lastMsgTs = job.createdAt;
    if (!entry.rootText) entry.rootText = job.inbound.rootText;
    if (notice) entry.noticeId = notice.id;
    state.convs[job.key] = entry;
    if (db) {
      const held = rememberConversation(db, job, { origin: notice ? "notice" : "user" });
      if (held) saveJob(db, job, { conversationId: held.conversationId });
    }
    pruneSeen();
    save();
    appendLog({ event: "accepted", job: job.id, key: job.key, session: job.session, notice: notice?.id ?? null });
    return job;
  }

  function callerChain() {
    const inside = process.env.AGENT_RELAY_SELF_CHAIN;
    return { inside: inside !== undefined, depth: Number(inside ?? 0) + 1 };
  }

  function recentlyScheduled(key) {
    const since = now() - 3_600_000;
    return Object.values(state.jobs ?? {}).filter((job) => job.key === key && kindOf(job) !== "conversation" && Date.parse(job.createdAt ?? "") > since).length;
  }

  const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

  function promptPathFor(name) {
    return join(config.userPromptsDir, "jobs", name, "prompt.md");
  }

  function writePromptFile(name, prompt) {
    const file = promptPathFor(name);
    const dir = join(config.userPromptsDir, "jobs", name);
    const temp = join(dir, `.prompt.md.${process.pid}.tmp`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(temp, prompt, { mode: 0o600 });
    renameSync(temp, file);
    return file;
  }

  // A scheduled job carries a round key. At fire time that key says where the round
  // belongs: the same conversation when it is that conversation's own session, otherwise
  // the thread whose last message the round posted (a loop round posts a notice).
  function scheduledTarget(job) {
    const entry = state.convs?.[job.key];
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
    const sameSession = entry && (job.key === entry.session || adapter.sessionFor(job.key, botId) === entry.session);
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
    const thread = entry?.messageId
      ?? (noticeId ? state.notices?.[noticeId]?.messageId : null)
      ?? job.inbound?.replyTo
      ?? adapter.resolveThread(job.key)
      ?? null;
    if (!thread) return { error: "E4002" };
    const key = adapter.sessionFor(thread, botId);
    return { key, session: adapter.sessionFor(key, botId), channel: entry?.channel ?? null, thread };
  }

  async function failScheduledRound(job, code) {
    job.status = "failed";
    job.code = code;
    job.error = code;
    job.updatedAt = isoNow();
    persistJob(job);
    save();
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
      log("warn", "scheduled-failed-notice", String(error?.message ?? error));
    }
    return "failed";
  }

  // Where a due job goes once it is due: resolve the target, merge a --join wake into a
  // running turn when it can, or queue it behind whatever is running on its key.
  async function fireDueJob(job) {
    // A --join wake goes into the turn that is already running on the key it was
    // scheduled from; only a wake that finds nothing running resolves its target.
    if (job.kind === "wake") {
      const steered = await steerIntoRunning({ ...job.inbound, key: job.key, kind: "wake" }, "wake");
      if (steered) {
        job.status = "done";
        job.answer = null;
        job.mergedInto = steered.job;
        job.updatedAt = isoNow();
        persistJob(job);
        appendLog({ event: "job-merged", job: job.id, key: job.key, into: steered.job });
        return "merged";
      }
    }
    if (job.kind === "scheduled" || job.kind === "wake") {
      const target = scheduledTarget(job);
      if (target.error) return failScheduledRound(job, target.error);
      job.key = target.key;
      job.session = target.session;
      job.inbound = {
        ...job.inbound,
        key: target.key,
        session: target.session,
        channel: target.round ? target.channel : target.channel ?? job.inbound?.channel ?? null,
        replyTo: target.thread,
      };
    }
    if (keyIsBusy(job.key, job)) {
      if (!job.waitLoggedAt) {
        job.waitLoggedAt = isoNow();
        appendLog({ event: "job-waiting-key", job: job.id, key: job.key, lateMs: now() - Date.parse(job.dueAt ?? "") });
      }
      return "waiting";
    }
    job.status = "queued";
    job.lateMs = now() - Date.parse(job.dueAt ?? "");
    job.waitLoggedAt = undefined;
    job.updatedAt = isoNow();
    persistJob(job);
    if (!state.inbox.includes(job.id)) state.inbox.push(job.id);
    appendLog({ event: "job-due", job: job.id, key: job.key, lateMs: job.lateMs, chain: job.chain });
    return "queued";
  }

  async function scheduleJob({ key, name, prompt, dueAt, join = false, graceMs = DEFAULT_GRACE_MS, targetRoundId = null, conversationId = null } = {}) {
    if (!NAME_PATTERN.test(String(name ?? ""))) return { rejected: "name-invalid" };
    let key2 = key;
    if (conversationId != null) {
      if (!db) return { rejected: "no-state-db" };
      const conv = conversationById(db, conversationId);
      const thread = conv ? state.convs ? db.query("SELECT t.thread_ts FROM threads t WHERE t.id = ?").get(conv.thread_id) : null : null;
      if (!conv || !thread) return { rejected: "unknown-conversation" };
      key2 = `slack-${String(thread.thread_ts).replaceAll(".", "")}-${conv.bot_id}`;
    } else if (targetRoundId != null) {
      if (!db) return { rejected: "no-state-db" };
      const round = roundById(db, targetRoundId);
      if (!round) return { rejected: "unknown-round" };
      key2 = `${round.loop_id}-r${round.round}`;
    } else if (!state.convs[key]) return { rejected: "unknown-key" };
    key = key2;
    const body = String(prompt ?? "").trim();
    if (!body) return { rejected: "empty-prompt" };
    if (Buffer.byteLength(body) > PROMPT_MAX_BYTES) return { rejected: "too-long" };
    if (state.seen?.[name] || existsSync(promptPathFor(name))) return { rejected: "name-taken" };
    if (recentlyScheduled(key) >= RUNAWAY_PER_HOUR) return { rejected: "runaway" };
    const parsed = Date.parse(dueAt ?? "");
    const at = Number.isFinite(parsed) ? parsed : now();
    const context = adapter.selfContext(key);
    let promptFile;
    try {
      promptFile = writePromptFile(String(name), body);
    } catch (error) {
      log("warn", "prompt-write", String(error?.message ?? error));
      return { rejected: "write-failed" };
    }
    const inbound = {
      key,
      session: adapter.sessionFor(key),
      dedupeId: name,
      name,
      promptFile,
      text: body,
      rootText: state.convs[key]?.rootText ?? body,
      authorId: "self",
      messageId: null,
      ...context,
    };

    const caller = callerChain();
    // A --join wake that fires now goes straight into the turn already running on this
    // key; nothing is created when it lands.
    if (at <= now() && join) {
      const steered = await steerIntoRunning({ ...inbound, key, kind: "wake" }, "wake");
      if (steered) return steered;
    }
    const job = createJob(state, inbound, isoNow);
    job.kind = join ? "wake" : "scheduled";
    job.targetRoundId = targetRoundId ?? null;
    job.conversationId = conversationId != null ? Number(conversationId) : null;
    job.chain = caller.depth;
    job.dueAt = isoAt(at);
    job.expiresAt = isoAt(at + graceMs);
    job.status = "scheduled";
    state.jobs[job.id] = job;
    state.seen[inbound.name] = job.id;
    const entry = state.convs[key] ?? { session: job.session, rootText: job.inbound.rootText, lastMsgTs: null, messageId: null, activeJob: null };
    if (!entry.rootText) entry.rootText = job.inbound.rootText;
    state.convs[key] = entry;
    pruneSeen();
    save();
    appendLog({ event: "job-scheduled", job: job.id, key, due: job.dueAt, chain: job.chain });
    persistJob(job);
    if (at <= now()) {
      await fireDueJob(job);
      save();
      drainInbox();
    }
    return { job: job.id };
  }

  function findJobByName(name) {
    const id = state.seen?.[name];
    if (id && state.jobs[id]) return state.jobs[id];
    return Object.values(state.jobs ?? {}).find((job) => job.inbound?.name === name) ?? null;
  }

  function cancelScheduled({ name } = {}) {
    const job = findJobByName(String(name ?? ""));
    if (!job) return { rejected: "unknown" };
    if (job.status !== "scheduled") return { rejected: "already-started", job: job.id };
    job.status = "cancelled";
    job.error = "cancelled";
    job.updatedAt = isoNow();
    persistJob(job);
    save();
    appendLog({ event: "job-cancelled", job: job.id, key: job.key, name });
    return { job: job.id };
  }

  function loopLastLine(loop) {
    const at = Date.parse(loop.lastRunAt ?? "");
    if (!Number.isFinite(at)) return "This is the first round.";
    return `${localStamp(at)} ${loop.lastOutcome ?? "-"} (${loop.lastRunId ?? "-"})`;
  }

  function loopOfRound(job) {
    if (job?.loop?.id) return job.loop;
    const parsed = parseRoundKey(job?.key);
    const loop = parsed ? state.loops?.[parsed.loopId] : null;
    if (!loop) return null;
    return {
      id: loop.id,
      title: loop.title ?? null,
      round: parsed.round,
      prompt: resolveLoopPrompt(canonicalPromptPath(config.configDir, loop.id)).text ?? "",
      promptFile: canonicalPromptPath(config.configDir, loop.id),
      dir: loopDir(config.configDir, loop.id),
      last: loopLastLine(loop),
      trigger: "resume",
      lateMs: 0,
      botId: job.inbound?.botId ?? loopBotId(loop),
    };
  }

  function roundTargetOf(job) {
    if (kindOf(job) === "loop") return job.loop ?? loopOfRound(job);
    if (job.targetRoundId != null) return loopOfRound(job);
    return null;
  }

  function openRoundJob(loop) {
    const jobId = state.seen?.[loop.lastRunId];
    if (!jobId || jobId === "legacy") return null;
    const job = state.jobs?.[jobId];
    return job && !isFinished(job) ? job : null;
  }

  function roundJobIdsOf(loopId) {
    const pattern = new RegExp(`^${loopId}-r\\d+$`);
    return Object.keys(state.jobs ?? {}).filter((id) => pattern.test(String(state.jobs[id]?.key ?? "")));
  }

  function loopBusy(loopId) {
    return roundJobIdsOf(loopId).some((id) => !isFinished(state.jobs[id]));
  }

  function purgeLoopEverywhere(loopId) {
    const pattern = new RegExp(`^${loopId}-r\\d+$`);
    const jobIds = new Set(roundJobIdsOf(loopId));
    for (const id of jobIds) delete state.jobs[id];
    for (const [key, value] of Object.entries(state.seen ?? {})) {
      if (pattern.test(key) || jobIds.has(value)) delete state.seen[key];
    }
    for (const key of Object.keys(state.convs ?? {})) {
      if (pattern.test(key)) delete state.convs[key];
    }
    state.inbox = (state.inbox ?? []).filter((id) => !jobIds.has(id));
    delete state.loops[loopId];
    if (db) purgeLoop(db, loopId, [...jobIds]);
    try {
      unlinkSync(loopHistoryFile(loopHistoryDir, loopId));
    } catch {}
    save();
    appendLog({ event: "loop-deleted", loop: loopId, jobs: jobIds.size });
  }

  async function runLoopRound(loop, { trigger = "tick" } = {}) {
    const at = now();
    const round = Number(loop.lastRound ?? 0) + 1;
    const runId = roundKeyFor(loop.id, round);
    const header = roundTitle(loop, round);
    const lateMs = loopLateMs(loop, at);
    const promptFile = canonicalPromptPath(config.configDir, loop.id);
    const source = resolveLoopPrompt(promptFile);
    const ownerBot = loopBotId(loop);
    const job = acceptJob({
      key: runId,
      session: adapter.sessionFor(runId, ownerBot),
      dedupeId: runId,
      text: header,
      rootText: header,
      channel: null,
      messageId: null,
      thread: null,
      replyTo: null,
      attachments: [],
      botId: ownerBot,
    });
    job.kind = "loop";
    job.chain = 0;
    job.dueAt = isoAt(at - lateMs);
    job.lateMs = lateMs;
    job.loop = {
      id: loop.id,
      title: loop.title ?? null,
      round,
      prompt: source.text ?? "",
      promptFile,
      dir: loopDir(config.configDir, loop.id),
      last: loopLastLine(loop),
      trigger,
      lateMs,
      botId: ownerBot,
    };
    if (db) {
      ensureLoop(db, loop, at);
      persistJob(job);
      rememberRound(db, { loopId: loop.id, round, jobId: job.id, startedAt: at });
    }
    if (db) touchLoop(db, { loopId: loop.id, round, runId, at });
    loop.lastRound = round;
    loop.lastRunId = runId;
    loop.lastRunAt = isoAt(at);
    loop.lastOutcome = null;
    state.meta.loopRoundStamps = [...(state.meta.loopRoundStamps ?? []), isoAt(at)].slice(-400);
    save();
    appendLog({ event: "loop-round", loop: loop.id, runId, job: job.id, trigger, lateMs });
    if (source.error) {
      job.status = "failed";
      job.error = source.error;
      job.loopRoundStatus = "failed";
      job.updatedAt = isoNow();
      persistJob(job);
      save();
      appendLog({ event: "prompt-source", loop: loop.id, runId, error: source.error, path: promptFile });
      await finishRound(job);
      return job;
    }
    drainInbox();
    return job;
  }

  function isQuietBody(text) {
    const body = String(text ?? "");
    if (!body.trim()) return true;
    return isQuietAnswer(body);
  }

  // The quiet word is a loop-round rule only: one message that is exactly this word,
  // whitespace and markdown decoration aside, is quiet in full; the word anywhere else
  // in a body is text. Conversation-category replies are never filtered on it. A blank
  // body is not "quiet" here; isQuietBody's blank check drops empty rounds.
  function isQuietAnswer(text) {
    const body = String(text ?? "").trim();
    if (!body) return false;
    return body.replace(QUIET_DECORATION, "").trim().toUpperCase() === QUIET_WORD;
  }

  async function settleRoundDelivery(job, delivered) {
    if (delivered) {
      if (job.status !== "failed") job.status = "done";
      job.answer = undefined;
      job.updatedAt = isoNow();
      persistJob(job);
      save();
      return job.status;
    }
    const entry = state.convs[job.key];
    const mainId = entry?.messageId ?? null;
    if (!mainId) return deliverRound(job);
    const answer = String(job.answer ?? "");
    const media = extractMedia(answer);
    const text = media.text.trim();
    const files = media.files;
    if (!text && !files.length) return deliverRound(job);
    const ctx = { channel: entry.channel ?? null, replyTo: mainId, botId: botIdOfJob(job) };
    let sent = null;
    try {
      if (text) sent = await adapter.reply(ctx, text);
      if (files.length) await adapter.postMedia(ctx, files);
      job.parts = [...(job.parts ?? []), { i: (job.parts ?? []).length, messageId: sent?.messageId ?? null, hash: hashOf(text || ""), sentAt: isoNow() }];
      appendLog({ event: "answer-sent", job: job.id, key: job.key, index: job.parts.length, chars: text.length, parts: 1 });
    } catch (error) {
      log("warn", "round-thread", job.id, String(error?.message ?? error));
      job.code = job.code ?? "E4001";
      appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "thread", landed: sent ? "thread" : "none" });
    }
    if (job.status !== "failed") job.status = "done";
    job.answer = undefined;
    job.updatedAt = isoNow();
    persistJob(job);
    save();
    return job.status;
  }

  async function deliverRound(job) {
    const answer = String(job.answer ?? "");
    const media = extractMedia(answer);
    const text = media.text.trim();
    const files = media.files;
    if (isQuietBody(text) && !files.length) {
      job.status = "done";
      job.noop = true;
      job.answer = undefined;
      job.updatedAt = isoNow();
      persistJob(job);
      save();
      appendLog({ event: "round-noop", job: job.id, key: job.key, bytes: Buffer.byteLength(text) });
      return job.status;
    }
    let notice = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        notice = await notices.emit({
          head: roundTitle(job.loop, job.loop.round),
          text,
          group: LOOP_GROUP,
          botId: botIdOfJob(job),
        });
        break;
      } catch (error) {
        log("warn", "round-deliver", `attempt=${attempt}`, String(error?.message ?? error));
        job.deliveryAttempts = attempt;
        job.deliveryFailedAt = isoNow();
        if (attempt < MAX_DELIVERY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0));
      }
    }
    if (!notice) {
      job.status = "failed";
      job.error = job.error ?? "reply-failed";
      job.updatedAt = isoNow();
      persistJob(job);
      save();
      return job.status;
    }
    job.noticeId = notice.id;
    job.parts = [{ i: 0, messageId: notice.messageId ?? null, hash: hashOf(text), sentAt: isoNow() }];
    const entry = state.convs[job.key];
    if (entry) {
      if (notice.messageId) entry.messageId = String(notice.messageId);
      if (notice.channel) entry.channel = String(notice.channel);
    }
    if (db && notice.messageId && job.loop) {
      attachRoundThread(db, { loopId: job.loop.id, round: job.loop.round, messageTs: notice.messageId, channel: job.inbound?.channel ?? null, at: now() });
    }
    if (files.length) {
      const ctx = { channel: notice.channel ?? null, replyTo: notice.messageId ?? null, botId: botIdOfJob(job) };
      try {
        const posted = await adapter.postMedia(ctx, files);
        job.parts = [...job.parts, { i: 1, kind: "media", messageId: null, hash: mediaHash(files), sentAt: isoNow() }];
        if (posted?.degraded) {
          job.code = "E4001";
          appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
        }
      } catch (error) {
        log("warn", "round-media", job.id, String(error?.message ?? error));
        job.code = "E4001";
        appendLog({ event: "delivery-degraded", code: "E4001", job: job.id, key: job.key, scope: "media", landed: "thread" });
      }
    }
    job.status = "done";
    job.answer = undefined;
    job.updatedAt = isoNow();
    persistJob(job);
    save();
    return job.status;
  }

  async function finishRound(job) {
    const loop = state.loops?.[job.loop?.id];
    const runId = roundKeyFor(job.loop.id, job.loop.round);
    const roundRow = db ? roundFor(db, job.loop.id, job.loop.round) : null;
    const agentSessionId = roundRow?.agent_session_id ?? state.convs?.[job.key]?.harnessSessionId ?? null;
    const messageId = state.convs?.[job.key]?.messageId ?? job.parts?.[0]?.messageId ?? null;
    const roundOk = job.loopRoundStatus !== "failed";
    const noop = Boolean(job.noop);
    const delivered = job.status === "done" && !noop;
    const outcome = noop && roundOk ? "noop" : roundOk && delivered && messageId ? "ok" : "failed";
    if (outcome === "failed" && !job.error) job.error = roundOk ? (delivered ? "no-message-id" : "reply-failed") : job.loopRoundStatus ?? "failed";
    if (loop) {
      loop.lastMessageId = messageId;
      loop.lastOutcome = outcome;
      // A round accepted before a `loop update --bot` belongs to the bot that ran it: its
      // failure must not land on the streak, or trip the pause, of the bot that replaced it.
      const roundBot = job.loop.botId ?? loopBotId(loop);
      if (loopBotId(loop) === roundBot) {
        loop.failStreak = outcome === "failed" ? Number(loop.failStreak ?? 0) + 1 : 0;
        if (loop.failStreak >= 3 && loop.state === "armed") {
          loop.state = "paused";
          const at = now();
          notices
            .emit({ head: messageText("N2001", at), text: loop.id, group: SYSTEM_GROUP, at })
            .catch((error) => log("warn", "loop-pause-notice", String(error?.message ?? error)));
        }
      }
      if (db) saveLoop(db, loop, now());
    }
    appendRound(loopHistoryDir, job.loop.id, {
      runId,
      loopId: job.loop.id,
      round: job.loop.round,
      roundId: roundRow?.id ?? null,
      agentSessionId,
      at: isoNow(),
      trigger: job.loop.trigger,
      jobId: job.id,
      key: job.key,
      bot: job.loop.botId ?? null,
      messageId,
      outcome,
      error: job.error ?? null,
      lateMs: job.loop.lateMs ?? 0,
      output: truncateOutput(job.loopOutput ?? ""),
    });
    save();
  }

  function throttleNotice(loopId = "") {
    const at = Date.parse(state.meta.loopThrottleAt ?? "");
    if (Number.isFinite(at) && now() - at < 3_600_000) return;
    const noticedAt = now();
    state.meta.loopThrottleAt = isoAt(noticedAt);
    save();
    notices
      .emit({ head: messageText("N2002", noticedAt), text: String(loopId ?? ""), group: SYSTEM_GROUP, at: noticedAt })
      .catch((error) => log("warn", "loop-throttle-notice", String(error?.message ?? error)));
  }

  async function startDueLoops() {
    const at = now();
    let started = 0;
    for (const loop of Object.values(state.loops ?? {})) {
      const reason = roundSkipReason({
        loop,
        nowMs: at,
        openJob: openRoundJob(loop),
        running: running.size,
        maxWorkers: adapter.maxWorkers,
        roundsLastHour: roundsInLastHour(state.meta.loopRoundStamps, at) + started,
        hourLimit: LOOP_ROUNDS_PER_HOUR,
      });
      if (reason === "throttled") {
        throttleNotice(loop.id);
        continue;
      }
      if (reason === "busy") {
        loop.lastSkipAt = isoAt(at);
        save();
        appendLog({ event: "loop-skip", loop: loop.id, at: isoAt(at) });
        continue;
      }
      if (reason) continue;
      await runLoopRound(loop, { trigger: "tick" });
      started += 1;
    }
    return started;
  }

  /**
   * Who is calling: in a round, look at this round's job author_type; in the terminal, only trust command.terminal (the CLI has
   * verified stdin is a TTY). No db, no session, or no running round in the session — none of these is a
   * legitimate write.
   */
  function soulCaller(command) {
    const conversationId = Number(command.conversationId);
    if (Number.isFinite(conversationId) && conversationId > 0) {
      const row = conversationById(db, conversationId);
      if (!row) return { refused: "not-in-turn" };
      const job = db
        .query(`SELECT author_type, bot_id FROM jobs
                 WHERE conversation_id = ? AND status IN ('running','retrying','answered')
                 ORDER BY id DESC LIMIT 1`)
        .get(conversationId);
      if (!job) return { refused: "not-in-turn" };
      return { conversationId, human: String(job.author_type ?? "") === "human", botId: job.bot_id ?? row.bot_id };
    }
    if (command.terminal === true) return { conversationId: null, human: true, botId: "terminal" };
    return { refused: "human-only" };
  }

  /**
   * soul's six actions. Write operations re-verify the human on the daemon side: the CLI's latch only proves "it is the terminal" or
   * "it carries some round's id", not that the round was human-triggered.
   */
  function applySoulCommand(command) {
    const op = String(command.op ?? "");
    if (!db) return { op, refused: "no-state" };
    const caller = soulCaller(command);
    if (caller.refused) return { op, refused: caller.refused };
    if (op === "soul-set") {
      if (!caller.human) return { op, refused: "human-only" };
      const name = String(command.name ?? "");
      const refused = validateSoulName(name) ?? validateSoulContent(command.content);
      if (refused) return { op, refused };
      const soul = upsertSoul(db, { name, content: command.content, createdBy: caller.botId, at: now() });
      const reload = soul.created || !soul.changed ? [] : markSoulChanged(db, soul.id);
      appendLog({ event: "soul-set", name, created: soul.created, changed: soul.changed, reload });
      return { op, name, created: soul.created, reload };
    }
    if (op === "soul-list") {
      const activeId = caller.conversationId == null ? null : conversationSoulId(db, caller.conversationId);
      const rows = listSouls(db).map((row) => ({
        name: row.name,
        bytes: Buffer.byteLength(row.content),
        edited: isoAt(row.updated_at),
        active: activeId != null && row.id === activeId,
      }));
      return { op, rows };
    }
    if (op === "soul-show") {
      const row = soulByName(db, command.name);
      if (!row) return { op, refused: "not-found" };
      return { op, name: row.name, content: row.content };
    }
    if (op === "soul-delete") {
      if (!caller.human) return { op, refused: "human-only" };
      const row = soulByName(db, command.name);
      if (!row) return { op, refused: "not-found" };
      const inUse = conversationsUsingSoul(db, row.id);
      if (inUse.length) return { op, refused: "soul-in-use", conversations: inUse.map((item) => item.id) };
      deleteSoul(db, row.id);
      appendLog({ event: "soul-delete", name: row.name });
      return { op, name: row.name };
    }
    if (op === "soul-load") {
      if (caller.conversationId == null) return { op, refused: "not-in-turn" };
      const row = soulByName(db, command.name);
      if (!row) return { op, refused: "not-found" };
      const current = conversationSoulId(db, caller.conversationId);
      if (current === row.id) return { op, name: row.name, content: row.content, reset: false };
      setConversationSoul(db, caller.conversationId, row.id);
      appendLog({ event: "soul-load", name: row.name, conversation: caller.conversationId, reset: true });
      return { op, name: row.name, content: row.content, reset: true };
    }
    if (op === "soul-unload") {
      if (caller.conversationId == null) return { op, refused: "not-in-turn" };
      if (conversationSoulId(db, caller.conversationId) == null) return { op, refused: "no-soul" };
      setConversationSoul(db, caller.conversationId, null);
      appendLog({ event: "soul-unload", conversation: caller.conversationId, reset: true });
      return { op, reset: true };
    }
    return { op, refused: "unknown-command" };
  }

  /**
   * `conversation reload` and `conversation status`. They act on exactly one session: the caller comes in with
   * its own round's conversation id, and the kernel does not guess another for it. No session means not-in-turn.
   *
   * reload only sets the mark; it does not close the worker or cancel the running round: it takes effect at the start of the next ordinary
   * message (prepareTurn). scheduled / loop rounds do not consume it; the mark stays on the session waiting for that ordinary message.
   * The identity (`soul_id`) does not move: a reload clears the context, not the person.
   */
  function applyConversationCommand(command) {
    const op = String(command.op ?? "");
    if (!db) return { op, refused: "no-state" };
    const caller = soulCaller(command);
    if (caller.refused) return { op, refused: caller.refused };
    const row = conversationById(db, caller.conversationId);
    if (!row) return { op, refused: "not-in-turn" };
    const conversationId = row.id;
    if (op === "conversation-status") {
      const soul = soulForConversation(db, conversationId);
      return {
        op,
        conversation: conversationId,
        agent_session_id: row.agent_session_id ?? null,
        reset_pending: Number(row.reset_pending ?? 0) === 1,
        soul: soul?.name ?? null,
      };
    }
    if (op === "conversation-reload") {
      if (!caller.human) return { op, refused: "human-only" };
      // hand the dropped session id back with the receipt: if it is null, this shot hit a cold session.
      const session = row.agent_session_id ?? null;
      requestConversationReset(db, conversationId);
      appendLog({ event: "conversation-reload", conversation: conversationId, session });
      return { op, conversation: conversationId, session, takesEffect: "next-message" };
    }
    return { op, refused: "unknown-command" };
  }

  async function applyLoopCommand(command) {
    const op = String(command.op ?? "");
    const loops = state.loops;
    /** The bots this slack daemon actually configured. No table (unit tests) means nothing to check. */
    const botTable = (() => {
      const table = adapter.bots;
      return table && typeof table === "object" && Object.keys(table).length ? table : null;
    })();
    const botProblem = (botId) => validateBotId(botId) ?? (botTable && !botTable[String(botId ?? "").trim()] ? "unknown-bot" : null);
    if (op === "loop-create") {
      const id = String(command.id ?? "");
      if (!isLoopId(id)) return { op, refused: "bad-loop-id" };
      const refused =
        validateSchedule({ cron: command.cron }) ??
        validateLoopTitle(command.title) ??
        validateLoopPrompt({ id, configDir: config.configDir });
      if (refused) return { op, refused };
      if (loops[id]) return { op, refused: "duplicate", id };
      if (activeLoopCount(loops) >= 20) return { op, refused: "too-many-loops" };
      const botId = String(command.botId ?? "").trim();
      const botRefused = botProblem(botId);
      if (botRefused) return { op, refused: botRefused };
      const created = createLoop({
        id,
        configDir: config.configDir,
        cron: command.cron ?? null,
        title: command.title ?? null,
        botId,
        createdBy: command.createdBy ?? null,
        nowIso: isoNow(),
      });
      loops[id] = created;
      if (db) saveLoop(db, created, now());
      save();
      return { op, id };
    }
    if (op === "loop-run") {
      const loop = loops[command.id];
      if (!loop) return { op, refused: "not-found" };
      if (loop.state === "deleted") return { op, refused: "deleted" };
      if (openRoundJob(loop)) return { op, refused: "busy" };
      const job = await runLoopRound(loop, { trigger: "manual" });
      return { op, id: loop.id, job: job.id };
    }
    const loop = loops[command.id];
    if (!loop) return { op, refused: "not-found" };
    if (op === "loop-delete") {
      if (loopBusy(loop.id)) return { op, refused: "busy" };
      purgeLoopEverywhere(loop.id);
      return { op, id: loop.id, deleted: true };
    }
    if (op === "loop-state") {
      const next = String(command.state ?? "");
      if (!["armed", "paused"].includes(next)) return { op, refused: "bad-state" };
      loop.state = next;
      if (next === "armed") loop.failStreak = 0;
      if (db) saveLoop(db, loop, now());
      save();
      return { op, id: loop.id, state: loop.state };
    }
    if (op === "loop-update") {
      if (command.cron !== undefined) {
        const refused = validateSchedule({ cron: command.cron });
        if (refused) return { op, refused };
        loop.cron = command.cron;
        loop.lastSkipAt = null;
      }
      if (command.title !== undefined) {
        const refused = validateLoopTitle(command.title);
        if (refused) return { op, refused };
        loop.title = normalizeLoopTitle(command.title);
      }
      if (command.botId !== undefined) {
        const botId = String(command.botId ?? "").trim();
        const botRefused = botProblem(botId);
        if (botRefused) return { op, refused: botRefused };
        // A round already in flight keeps the bot it was accepted with; this lands on the next one.
        const from = loopBotId(loop);
        if (from !== botId) {
          loop.botId = botId;
          loop.failStreak = 0;
          appendLog({ event: "loop-bot", loop: loop.id, from, to: botId });
        }
      }
      if (db) saveLoop(db, loop, now());
      save();
      return { op, id: loop.id };
    }
    return { op, refused: "unknown-op" };
  }

  async function startDueDeliveries() {
    for (const job of Object.values(state.jobs ?? {})) {
      if (job.status !== "retrying") continue;
      const due = Date.parse(job.deliveryRetryAt ?? "");
      if (Number.isFinite(due) && due > now()) continue;
      if (keyIsBusy(job.key, job)) continue;
      job.status = "answered";
      job.updatedAt = isoNow();
      save();
      await deliver(job);
      return 1;
    }
    return 0;
  }

  async function startDueJobs() {
    let touched = 0;
    for (const job of Object.values(state.jobs ?? {})) {
      if (job.status !== "scheduled") continue;
      const due = Date.parse(job.dueAt ?? "");
      if (!Number.isFinite(due) || due > now()) continue;
      if (Date.parse(job.expiresAt ?? "") < now()) {
        job.status = "cancelled";
        job.error = "expired";
        job.updatedAt = isoNow();
        persistJob(job);
        appendLog({ event: "job-expired", job: job.id, key: job.key, due: job.dueAt });
        touched += 1;
        continue;
      }
      const outcome = await fireDueJob(job);
      if (outcome !== "waiting") touched += 1;
    }
    if (touched) save();
    drainInbox();
    return touched;
  }

  async function handleNoticeReply(inbound, notice) {
    // A notice posted as a channel root is context, not a session: the reply joins
    // the ordinary thread conversation keyed by that root and the bot that owns it.
    const key = String(inbound.key ?? "") || `notice-${notice.id}`;
    const keyed = {
      ...inbound,
      key,
      session: adapter.sessionFor(key),
      noticeId: notice.id,
      rootText: notice.text ?? inbound.text,
    };
    // A reply in a notice's thread is still a word to the turn that thread belongs to:
    // while that turn runs it interjects, instead of queueing a second job behind it.
    if (!(await replaceRunningTurn(keyed)) && (await deliveredAsSteer(keyed))) {
      appendLog({ event: "notice-steer", job: state.seen[inbound.dedupeId] ?? null, key, notice: notice.id });
      return "steered";
    }
    const job = acceptJob(keyed, { notice });
    if (guardBacklog(job)) {
      state.inbox = state.inbox.filter((id) => id !== job.id);
      job.status = "failed";
      job.error = "queue-backlog";
      job.updatedAt = isoNow();
      persistJob(job);
      delete state.seen[keyed.dedupeId];
      save();
      return "backlog";
    }
    startProgress(job);
    drainInbox();
    return "accepted";
  }

  async function steerTarget(inbound) {
    if (!allowsJoin(inbound)) return null;
    const worker = mapGet(workers, inbound.key);
    if (!worker || worker.exited()) return null;
    const activeId = state.convs[inbound.key]?.activeJob;
    const active = activeId ? state.jobs[activeId] : null;
    if (!active || isFinished(active)) return null;
    const snapshot = await probe(inbound.key);
    return snapshot.kind === "busy" ? { worker, job: active } : null;
  }

  async function addReceipt(inbound, key = inbound.key ?? null) {
    try {
      const receipt = await adapter.addReceipt({ messageId: inbound.messageId ?? null, channel: inbound.channel ?? null, thread: inbound.thread ?? null, key });
      return receipt ? { ...receipt, messageId: receipt.messageId ?? inbound.messageId ?? null } : null;
    } catch (error) {
      log("warn", "receipt-add", String(error?.message ?? error));
      return null;
    }
  }

  async function dropReceipts(job) {
    const receipts = job.receipts ?? [];
    job.receipts = [];
    if (!receipts.length) return;
    for (const receipt of receipts) {
      try {
        // The channel and bot travel with the receipt: by now the job's inbound context is gone,
        // and a platform's fallback channel is its default group, not this message's.
        await adapter.removeReceipt({
          messageId: receipt.messageId ?? null,
          channel: receipt.channel ?? job.inbound?.channel ?? null,
          botId: receipt.botId ?? job.inbound?.botId ?? null,
          key: job.key,
          receipt,
        });
      } catch (error) {
        log("warn", "receipt-remove", String(error?.message ?? error));
      }
    }
  }

  // A wake is the relay's own brief, not a person's message: it steers the words as they
  // are, without a `<message>` block naming a sender who never wrote them.
  async function steerIntoRunning(inbound, kind) {
    const target = await steerTarget({ ...inbound, kind });
    if (!target) return null;
    const payload = expandAttachments({ prompt: inbound.text, attachments: inbound.attachments });
    let disposition = null;
    try {
      disposition = await target.worker.steer(payload);
    } catch (error) {
      log("warn", "steer", String(error?.message ?? error));
    }
    if (!disposition) return null;
    state.seen[inbound.dedupeId] = target.job.id;
    target.job.steers = [...(target.job.steers ?? []), { ts: inbound.dedupeId, messageId: null, at: isoNow(), text: inbound.text, chars: String(inbound.text ?? "").length, disposition, consumed: false, kind }];
    target.job.updatedAt = isoNow();
    persistJob(target.job);
    save();
    appendLog({ event: "steer", job: target.job.id, key: inbound.key, chars: String(inbound.text ?? "").length, disposition, kind });
    return { job: target.job.id, outcome: "steered" };
  }

  /**
   * ACP refuses a second prompt on a live session, so a new message *replaces*
   * the running turn instead of waiting behind it: stop the turn, then let the
   * message become its own job. A harness with a native steer keeps steering.
   */
  async function replaceRunningTurn(inbound) {
    const worker = mapGet(workers, inbound.key);
    if (!worker || worker.exited?.() || worker.steerMode !== "none") return false;
    const activeId = state.convs[inbound.key]?.activeJob;
    const active = activeId ? state.jobs[activeId] : null;
    if (!active || isFinished(active)) return false;
    appendLog({ event: "interject-cancel", job: active.id, key: inbound.key });
    // Mark the job interrupted *before* the worker settles: the cancelled turn emits
    // its final message_end and agent_settled, and the stale result must find a
    // finished job, not a live one.
    // No "reply to continue" notice: the message that caused the stop is already here.
    await interrupt(active, { notice: false });
    try {
      await worker.abort?.();
    } catch (error) {
      log("warn", "interject-abort", String(error?.message ?? error));
    }
    return true;
  }

  async function deliveredAsSteer(inbound) {
    const target = await steerTarget(inbound);
    if (!target) return false;
    state.seen[inbound.dedupeId] = target.job.id;
    // Same block a turn's own message gets, so the session can tell who said it and where
    // the text ends; the attachment paths already ride inside it, only images take the side channel.
    const payload = expandAttachments({
      prompt: prompts.steerMessage({ adapter, inbound }),
      attachments: inbound.attachments,
      includeText: false,
    });
    let disposition = null;
    try {
      disposition = await target.worker.steer(payload);
    } catch (error) {
      log("warn", "steer", String(error?.message ?? error));
    }
    if (!disposition) {
      delete state.seen[inbound.dedupeId];
      return false;
    }
    const receipt = await addReceipt(inbound, target.job.key);
    target.job.steers = [...(target.job.steers ?? []), { ts: inbound.dedupeId, messageId: inbound.messageId ?? null, at: isoNow(), text: inbound.text, chars: String(inbound.text ?? "").length, disposition, consumed: false }];
    if (receipt) {
      target.job.receipts = [...(target.job.receipts ?? []), receipt];
      if (isFinished(target.job)) await dropReceipts(target.job);
    }
    target.job.updatedAt = isoNow();
    // The row is the record: a restart must still know the words that were interjected.
    persistJob(target.job);
    save();
    appendLog({ event: "steer", job: target.job.id, key: inbound.key, chars: String(inbound.text ?? "").length, disposition });
    return true;
  }

  async function handle(inbound) {
    const known = state.seen[inbound.dedupeId];
    // A root notice's owner is already in threadSpeak (the adapter writes it when
    // posting). An explicit @ or a bot handoff must not inherit an older round key.
    const explicit = Array.isArray(inbound.mentioned) && inbound.mentioned.length > 0;
    const notice = inbound.relayed || explicit ? null : notices.match(inbound.replyIds ?? []);
    const existing = known ? state.jobs[known] : null;
    if (existing && !isFinished(existing)) {
      log("ignore", "duplicate-in-flight", existing.id);
      return "accepted";
    }
    if (known) {
      log("ignore", "duplicate", inbound.dedupeId);
      return "duplicate";
    }
    if (notice) return handleNoticeReply(inbound, notice);
    if (await replaceRunningTurn(inbound)) {
      // Fall through: the new message becomes its own round, and the worker is idle now.
    } else if (await deliveredAsSteer(inbound)) return "steered";

    const job = acceptJob(inbound);
    // Guard before the probe: acceptJob and guardBacklog are synchronous, so no other
    // handler can run drainInbox and start this job before the backlog decision.
    if (guardBacklog(job)) {
      state.inbox = state.inbox.filter((id) => id !== job.id);
      job.status = "failed";
      job.error = "queue-backlog";
      job.updatedAt = isoNow();
      persistJob(job);
      delete state.seen[inbound.dedupeId];
      save();
      return "backlog";
    }
    const live = mapGet(workers, inbound.key);
    const probed = live && !live.exited() ? await probe(inbound.key) : { kind: "absent" };
    if (probed.kind === "busy") {
      job.waitFor = "settled";
      persistJob(job);
    }
    startProgress(job);
    drainInbox();
    return "accepted";
  }

  async function reapWorker(pid) {
    if (!pid || !probeAlive(pid)) return "absent";
    try {
      kill(-pid, "SIGTERM");
    } catch {
      return "absent";
    }
    const deadline = Date.now() + stallGraceMs;
    while (probeAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
    if (!probeAlive(pid)) return "soft";
    try {
      kill(-pid, "SIGKILL");
    } catch {}
    return "hard";
  }

  function terminate(key, code, job, { graceMs = stallGraceMs } = {}) {
    const child = mapGet(children, key);
    if (!child) return Promise.resolve("absent");
    if (job?.id) notes.set(job.id, code);
    // Pooled session: cancel this slot only. Wait for its terminal; if it never comes,
    // kill the shared process only when no sibling turn is running.
    if (child.poolId) {
      return (async () => {
        try {
          await child.abort?.();
        } catch (error) {
          log("warn", "pool-abort", String(error?.message ?? error));
        }
        const settled = await (child.waitSettled?.(30_000) ?? Promise.resolve(true)).catch(() => false);
        if (settled) return "soft";
        if (child.hasOtherRunning?.()) {
          appendLog({ event: "pool-stuck", key, pid: child.pid ?? null });
          return "stuck";
        }
        try {
          kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill?.("SIGKILL");
          } catch {}
        }
        return "hard";
      })();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearInterval(watch);
        clearTimeout(timer);
        resolve(result);
      };
      const watch = setInterval(() => {
        if (!mapHas(children, key)) finish("soft");
      }, 250);
      const timer = setTimeout(() => {
        if (!mapHas(children, key)) return finish("soft");
        try {
          kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        finish("hard");
      }, graceMs);
      watch.unref?.();
      timer.unref?.();
      try {
        kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    });
  }

  function cancel(key) {
    if (!mapHas(children, key)) return false;
    const activeId = state.convs?.[key]?.activeJob;
    const job = activeId ? state.jobs[activeId] : latestJobFor(key);
    terminate(key, terminationCode(job), job).catch((error) => log("warn", "cancel-stop", String(error?.message ?? error)));
    return true;
  }

  return {
    state,
    save,
    flushState: flush,
    handle,
    recover,
    onReady,
    cancel,
    cancelJob,
    restartJob,
    checkRestart,
    drainCommands,
    checkStall,
    checkLoopHealth,
    checkBudget,
    budgetOf,
    scheduleJob,
    cancelScheduled,
    startDueJobs,
    startDueDeliveries,
    startDueLoops,
    notices,
    prompts,
    redeliver,
    stats: () => ({ running: running.size, pending: state.inbox.length }),
    pruneLogs: () => {
      const logs = pruneOldFiles(logDir, RETENTION_MS, now());
      pruneOldFiles(commandDir, COMMAND_TTL_MS, now());
      const roundsHistory = pruneHistory(loopHistoryDir, now());
      const jobs = db ? pruneStateDb(db, now()) : pruneState(state, now());
      if (jobs) save();
      try {
        const pruned = adapter.prune();
        if (pruned && typeof pruned.catch === "function") pruned.catch((error) => log("warn", "prune", String(error?.message ?? error)));
      } catch (error) {
        log("warn", "prune", String(error?.message ?? error));
      }
      return { logs, jobs, roundsHistory };
    },
    log,
  };
}
