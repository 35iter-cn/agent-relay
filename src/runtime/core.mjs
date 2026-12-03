import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWorkerFactory, createPoolFactory, expandAttachments, isPoolableKind, workerKindFromBin } from "../workers/index.mjs";
import { join } from "node:path";
import { appendDailyJsonl, createLog } from "../shared/log.mjs";
import { DEFAULTS } from "../config.mjs";
import { isoAt, localStamp } from "../shared/time.mjs";
import { pruneOldFiles } from "../shared/retention.mjs";
import { ensurePrivateDir } from "../shared/fs.mjs";
import { ensureRelayShim, pathWith } from "../shared/relay-bin.mjs";
import { pruneState } from "../state/prune.mjs";
import { bootNoticeText, readBootId, shouldAnnounceBoot } from "../shared/boot.mjs";
import { spawnDetachedRestart } from "../restart/execute.mjs";
import { createJob, ctxOf, isFinished, kindOf } from "../jobs/model.mjs";
import { readProcStartTicks } from "../jobs/lease.mjs";
import { DELIVERY_RETRY_INTERVAL_MS, DELIVERY_RETRY_WINDOW_MS, MEDIA_RETRY_INTERVAL_MS, MEDIA_RETRY_WINDOW_MS, deliveryError, hashOf, isRetryable, planParts } from "../jobs/delivery.mjs";
import { extractMedia } from "../jobs/media.mjs";
import { declaredTimeoutMs, headOfArgs, readSessionSignal, TOOL_GRACE_MS } from "../jobs/signals.mjs";
import { nextAction } from "../jobs/next-action.mjs";
import { createStateStore } from "../state/store.mjs";
import { createNoticeService } from "../notices/service.mjs";
import { NOTICE_TITLES } from "../notices/title.mjs";
import { createPrompts } from "./prompts.mjs";
import { activeLoopCount, createLoop, isLoopId, loopBotId, normalizeLoopTitle, platformOfLoopId, validateLoopChange, validateLoopPromptSource, validateLoopTitle, validateSchedule } from "../loops/model.mjs";
import { resolveLoopPrompt } from "../loops/prompt.mjs";
import { LOOP_ROUNDS_PER_HOUR, loopLateMs, roundSkipReason, roundsInLastHour } from "../loops/schedule.mjs";
import { roundKeyFor, roundTitle, truncateOutput } from "../loops/round.mjs";
import { appendRound, findRound, listRounds, pruneHistory } from "../loops/history.mjs";

const RUNAWAY_PER_HOUR = 12;
/** Hard-coded worker idle: no active job → close after 3h. Replaces former RPC_IDLE_MS (10m). Not a config knob. */
export const WORKER_IDLE_MS = 3 * 60 * 60 * 1000;
/** Synthetic auto-wake settle when ACP sends no terminal; aligns with stall.silence default (10m). Tool-open pauses the timer. */
export const SYNTHETIC_SETTLE_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 2_000;
const DEFER_RETRY_MS = 2_000;
const DEFER_MAX_ATTEMPTS = 3;

const BUDGET_OVERRIDE_CAP = 2;
const BUDGET_NOTICE_RATIO = 0.75;
const RETENTION_MS = 72 * 3_600_000;
const SEEN_RETENTION_MS = 72 * 3_600_000;
const MAX_SEEN = 5000;
const COMMAND_TTL_MS = 10 * 60_000;

const STALL_SUBJECT_CHARS = 80;
const STALL_COMMAND_CHARS = 120;

export function oneLine(value, limit = STALL_SUBJECT_CHARS) {
  const line = String(value ?? "")
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item.length > 0) ?? "";
  const flat = line.replace(/\s+/g, " ");
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

export function stallStuckText({ silenceMs = 0, reason = "silent", tool = null } = {}) {
  const minutes = Math.max(1, Math.round(Number(silenceMs) / 60_000));
  if (reason !== "tool" || !tool) return `已经 ${minutes} 分钟没有进展`;
  const detail = tool.head ? `（${oneLine(tool.head, STALL_COMMAND_CHARS)}）` : "";
  return `工具 ${tool.name ?? "unknown"} 跑了 ${minutes} 分钟还没返回${detail}`;
}
const STATUS_TEXT = { done: "结束", failed: "失败", retrying: "重试中", cancelled: "已取消", interrupted: "被打断", queued: "排队中", scheduled: "已排期" };
const ACTION_TEXT = { cancel: "取消", restart: "重启" };
const PROMPT_MAX_BYTES = 8 * 1024;
const DEFAULT_GRACE_MS = 6 * 3_600_000;
const REAP_POLL_MS = 50;
const MAX_DELIVERY_ATTEMPTS = 3;
const QUIET_WORD = "NOOP";
const QUIET_DECORATION = /[`*_~]/g;
const EMPTY_RUN_PREFIX = "[无输出]";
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
  const opts = config.options?.relay ?? DEFAULTS.relay;
  const poolOpts = {
    enabled: Boolean(opts.pool?.enabled),
    maxSessions: opts.pool?.maxSessions ?? 3,
    maxAgeMs: opts.pool?.maxAgeMs ?? 4 * 3_600_000,
    firstFrameMs: opts.pool?.firstFrameMs ?? 30 * 60_000,
  };
  const timingDefaults = {
    stallMs: opts.stall.silenceMs,
    toolStallMs: opts.stall.toolMs,
    firstFrameMs: poolOpts.firstFrameMs,
    roundMaxMs: opts.turn.roundMaxMs,
    loopNoticeMs: opts.loop.noticeMs,
    loopRenoticeMs: opts.loop.renoticeMs,
    loopNoticeMax: opts.loop.noticeMax,
    loopParkMs: opts.loop.parkMs,
  };
  const timings = { ...timingDefaults, ...(deps.timings ?? {}) };
  const budgetGraceMs = opts.budget.graceMs;
  const stallCheckMs = opts.stall.checkMs;
  const restartOpts = { ...(DEFAULTS.relay.restart ?? {}), ...(opts.restart ?? {}) };
  const deliveryBackoff = Number.isFinite(deps.deliveryRetryMs)
    ? DELIVERY_BACKOFF_MS.map(() => deps.deliveryRetryMs)
    : Array.isArray(deps.deliveryBackoffMs)
      ? deps.deliveryBackoffMs
      : DELIVERY_BACKOFF_MS;
  const store = deps.store ?? createStateStore({ file: config.stateFile(adapter.name), log });
  const loopHistoryDir = config.loopHistoryDir ?? join(config.configDir, "loops");
  const state = store.state;
  const save = store.save;
  const notices = deps.notices ?? createNoticeService({ state, save, adapter, now, log });
  const prompts = deps.prompts ?? createPrompts({ dir: config.promptsDir, userDir: config.userPromptsDir, log, cli: config.cli, configDir: config.configDir });
  const children = new Map();
  const stallTimers = new Map();
  const workers = new Map();
  /** poolId → ACP pool (grok/opencode when relay.pool.enabled). */
  const pools = new Map();
  /** conversation key → { poolId, sessionId } — cross-pool unique. */
  const poolByKey = new Map();
  const idleTimers = new Map();
  const notes = new Map();
  const runtimeInbounds = new Map();
  const running = new Set();
  /** Per-key job event handler while a user (or synthetic) job owns the session fanout. */
  const sessionJobHandlers = new Map();
  /** jobId → in-flight progress reaction promise (not persisted on the job). */
  const progressPromises = new Map();
  /** key → { worker, off } for the durable per-session delivery listener. */
  const sessionDelivery = new Map();
  /** key → { text, timer, openTool } for in-flight orphan synthetic buffering. */
  const syntheticBuffers = new Map();
  const workerIdleMs = Number.isFinite(deps.workerIdleMs)
    ? deps.workerIdleMs
    : Number(opts.worker?.idleMs) || WORKER_IDLE_MS;
  const syntheticSettleMs = Number.isFinite(deps.syntheticSettleMs)
    ? deps.syntheticSettleMs
    : Number(opts.worker?.syntheticSettleMs) || SYNTHETIC_SETTLE_MS;
  const logDir = join(config.logDir, adapter.name);
  const commandDir = config.commandDir(adapter.name);
  ensurePrivateDir(logDir);
  ensurePrivateDir(commandDir);

  const isoNow = () => isoAt(now());

  function appendLog(record) {
    appendDailyJsonl(logDir, record, { now });
  }

  function hasSession(session) {
    try {
      if (readdirSync(config.sessionsDir).some((file) => file.endsWith(`_${session}.jsonl`))) return true;
    } catch {}
    // Grok/ACP (and any harness that does not write pi jsonl): resume id on the conv entry.
    const byKey = state.convs?.[session];
    if (byKey?.harnessSessionId) return true;
    for (const entry of Object.values(state.convs ?? {})) {
      if (entry?.session === session && entry.harnessSessionId) return true;
    }
    return false;
  }

  function sessionFileFor(session) {
    try {
      const name = readdirSync(config.sessionsDir).find((file) => file.endsWith(`_${session}.jsonl`));
      return name ? join(config.sessionsDir, name) : null;
    } catch {
      return null;
    }
  }

  function fallbackActivityAt(job, session) {
    const file = sessionFileFor(session);
    if (file) {
      try {
        return statSync(file).mtimeMs;
      } catch {}
    }
    return job.lease?.startedAt ?? Date.parse(job.createdAt);
  }

  function progress(job, session) {
    const activity = job.activity;
    if (activity && Number.isFinite(activity.at)) {
      return activity.open ? { kind: "tool", at: activity.at, tool: activity.open } : { kind: "entry", at: activity.at, tool: null };
    }
    const signal = readSessionSignal(sessionFileFor(session));
    if (signal.ok) {
      if (signal.open && Number.isFinite(signal.open.startedAt)) return { kind: "tool", at: signal.open.startedAt, tool: signal.open };
      if (Number.isFinite(signal.lastEntryAt)) return { kind: "entry", at: signal.lastEntryAt, tool: null };
    }
    return { kind: "fallback", at: fallbackActivityAt(job, session), tool: null };
  }

  async function checkStall(job) {
    if (job.status !== "running" || job.stallNotifiedAt) return null;
    const activity = progress(job, job.session);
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
        return await notices.emit({
          title: NOTICE_TITLES.stall,
          group: SYSTEM_GROUP,
          botId: botIdOfJob(job),
          text: prompts.stallNotice({
            task: oneLine(state.convs?.[job.key]?.rootText || job.inbound?.rootText || ""),
            round: "",
            stuck: stallStuckText({ silenceMs, reason: "silent" }),
            job: jobLabel(job),
            identity: identityLines(job),
            lastProgress: localStamp(waitingAt),
            silenceMinutes: Math.max(1, Math.round(silenceMs / 60_000)),
            kind: kindOf(job),
            roundCapMinutes: Math.round(timings.roundMaxMs / 60_000),
            parkMinutes: Math.round(timings.loopParkMs / 60_000),
          }),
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
    const fields = {
      task: state.convs?.[job.key]?.rootText || job.inbound?.rootText || "",
      round: job.inbound?.text ?? "",
      silenceMs,
      local: localStamp(at),
      reason: job.stallReason,
      tool,
    };
    try {
      const notice = await notices.emit({
        title: NOTICE_TITLES.stall,
        group: SYSTEM_GROUP,
        botId: botIdOfJob(job),
        text: prompts.stallNotice({
          task: oneLine(fields.task),
          round: fields.round && fields.round !== fields.task ? oneLine(fields.round) : "",
          stuck: stallStuckText(fields),
          job: jobLabel(job),
          identity: identityLines(job),
          lastProgress: fields.local,
          silenceMinutes: Math.max(1, Math.round(silenceMs / 60_000)),
          kind: kindOf(job),
          roundCapMinutes: Math.round(timings.roundMaxMs / 60_000),
          parkMinutes: Math.round(timings.loopParkMs / 60_000),
        }),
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

  function jobLabel(job) {
    return `${job.id}（${job.inbound?.name ?? "-"}）`;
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

  function identityLines(job) {
    const loopId = job.loop?.id ?? null;
    const loop = loopId ? state.loops?.[loopId] ?? null : null;
    const started = roundStartedAt(job);
    const elapsedMinutes = Math.max(1, Math.round((now() - started) / 60_000));
    return {
      loop: loop ? `${loop.title || loopId}（${loopId}）` : "",
      round: job.loop ? String(job.loop.round) : "",
      key: job.key ?? "",
      session: job.session ?? "",
      started: localStamp(started),
      elapsedMinutes: String(elapsedMinutes),
    };
  }

  function repliedSince(job) {
    const active = state.convs?.[job.key]?.activeJob;
    return Boolean(active) && active !== job.id;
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
      await notices.emit({
        title: NOTICE_TITLES.stall,
        group: SYSTEM_GROUP,
        botId: botIdOfJob(job),
        text: prompts.loopRunning({
          job: jobLabel(job),
          identity: identityLines(job),
          elapsedMinutes: String(Math.round(elapsed / 60_000)),
          parkMinutes: String(Math.round(timings.loopParkMs / 60_000)),
          count: String(job.loopNoticeCount),
        }),
      });
    } catch (error) {
      log("error", "loop-running-notice", String(error?.message ?? error));
      return null;
    }
    return "noticed";
  }

  async function parkLoopRound(job, elapsed) {
    if (job.loopParkedAt) return null;
    const { at: lastAt } = progress(job, job.session);
    const billedMinutes = Math.max(0, Math.round((lastAt - roundStartedAt(job)) / 60_000));
    job.loopParkedAt = isoNow();
    job.parkedRoundMinutes = billedMinutes;
    job.cutoffAt = isoAt(lastAt);
    save();
    appendLog({ event: "loop-parked", job: job.id, key: job.key, session: job.session, elapsedMs: elapsed, minutes: billedMinutes });
    const parkedNotice = prompts.loopParked({
      job: jobLabel(job),
      identity: identityLines(job),
      elapsedMinutes: String(Math.round(elapsed / 60_000)),
      billedMinutes: String(billedMinutes),
      lastProgress: localStamp(lastAt),
    });
    await terminate(job.key, parkedNotice);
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
          await notices.emit({
            title: NOTICE_TITLES.stall,
            group: SYSTEM_GROUP,
            text: prompts.budgetNotice({ minutes: Math.round(budget / 60_000), left: Math.max(1, Math.round((budget - elapsed) / 60_000)), job: job.id }),
          });
        } catch (error) {
          log("error", "budget-notice", String(error?.message ?? error));
        }
      }
      return null;
    }
    const { tool } = progress(job, job.session);
    if (tool && !job.budgetGracedAt) {
      job.budgetGracedAt = isoNow();
      job.budgetEndsAt = isoAt(now() + budgetGraceMs);
      save();
      appendLog({ event: "budget-grace", job: job.id, key: job.key, tool: tool.name ?? null, graceMs: budgetGraceMs });
      return null;
    }
    if (job.budgetGracedAt && now() < Date.parse(job.budgetEndsAt ?? "")) return null;
    job.budgetEndedAt = isoNow();
    job.autoTerminated = isoNow();
    job.cutoffAt = isoAt(now());
    save();
    appendLog({ event: "budget-timeout", job: job.id, key: job.key, session: job.session, elapsedMs: elapsed, budgetMs: budget });
    await terminate(job.key, prompts.budgetTerminated({ minutes: Math.round(budget / 60_000), job: job.id }));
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
      await adapter.reply(sendContext(job), text);
      return true;
    } catch (error) {
      log("error", "action-reply", String(error?.message ?? error));
      return false;
    }
  }

  async function redeliver({ job: jobId = null, key = "" } = {}) {
    const target = (jobId ? state.jobs[jobId] : null) ?? latestJobFor(String(key || jobId || ""));
    if (!target || !target.answer) return { job: target?.id ?? null, key: String(key || jobId || ""), outcome: "nothing-to-redeliver" };
    target.status = "answered";
    target.error = undefined;
    target.deliveryAttempts = 0;
    target.updatedAt = isoNow();
    save();
    const status = await deliver(target);
    return { job: target.id, key: target.key, outcome: status };
  }

  function dropQueued(key) {
    const dropped = [];
    for (const [id, job] of Object.entries(state.jobs)) {
      if (!job || job.key !== key || job.status !== "queued") continue;
      job.status = "cancelled";
      job.error = "stopped";
      job.updatedAt = isoNow();
      dropped.push(id);
    }
    if (dropped.length) state.inbox = state.inbox.filter((id) => !dropped.includes(id));
    if (dropped.length) save();
    return dropped;
  }

  function notRunningText(action, job) {
    const status = STATUS_TEXT[job?.status] ?? "结束";
    return `没有在跑的：最近一轮（${job.id}）状态是${status}，${ACTION_TEXT[action] ?? action}无事可做。`;
  }

  async function finishStalled({ key, action, text }) {
    const activeId = state.convs[key]?.activeJob;
    const active = activeId ? state.jobs[activeId] : null;
    const runningNow = Boolean(active) && children.has(key);
    if (!runningNow) {
      const dropped = dropQueued(key);
      if (!dropped.length) {
        const target = active ?? latestJobFor(key);
        appendLog({ event: "action", action, key, job: target?.id ?? null, note: "not-running" });
        if (target) await replyToJob(target, notRunningText(action, target));
        return false;
      }
      appendLog({ event: "action", action, key, job: dropped.join(","), note: "dequeued" });
      if (action !== "restart") {
        await replyToJob(active ?? latestJobFor(key), `丢掉了 ${dropped.length} 个还没开始的排队轮次。`);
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
      const from = roundStartedAt(job);
      const minutes = Math.max(0, Math.round((at - from) / 60_000));
      job.stallCancelled = true;
      job.cutoffAt = isoAt(at);
      job.cutoffBasis = stalled ? "progress" : "stop";
      save();
      const note = prompts.terminated({
        action,
        kind: kindOf(job),
        stalled,
        job: job.id,
        elapsedMinutes: minutes,
        from: localStamp(from),
        to: localStamp(at),
        lastProgress: localStamp(at),
      });
      outcome = await terminate(key, note);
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
      dedupeId: `stall-restart-${now()}`,
      text: prompt,
      rootText: base.inbound?.rootText ?? prompt,
    };
    const next = createJob(state, inbound, isoNow);
    next.auto = "stall-restart";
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
  function restartUnit(platform) {
    return String(restartOpts.unit ?? "agent-relay@%p").replace("%p", platform);
  }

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

  async function noticeRestart(text, event, fields = {}) {
    appendLog({ event, ...fields });
    try {
      await notices.emit({ title: NOTICE_TITLES.restart, group: SYSTEM_GROUP, text });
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

  async function spawnRestartUnit(request) {
    return spawnDetachedRestart({
      platform: adapter.name,
      unit: restartUnit(adapter.name),
      request,
      spawn,
      log,
      exitMs: restartOpts.spawnMs,
    });
  }

  async function checkRestart() {
    const req = state.restart;
    if (!req || req.status !== "pending") return null;
    const at = now();
    if (req.deadlineAt && at >= Date.parse(req.deadlineAt)) {
      const busy = busyCounts();
      req.status = "expired";
      req.waitedMs = at - Date.parse(req.requestedAt);
      save();
      await noticeRestart(prompts.restartExpired({ request: req.seq, active: busy.active, waited: Math.round(req.waitedMs / 60_000) }), "restart-expired", {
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
    appendLog({ event: "restart-stopping", request: req.seq, waitedMs: req.waitedMs, finished: req.finishedJobs });
    if (!(await spawnRestartUnit(req.seq))) {
      // No systemd-run: restart anyway, but nothing is left to report the health check.
      appendLog({ event: "restart-fallback", request: req.seq });
      try {
        const child = spawn("systemctl", ["--user", "restart", restartUnit(adapter.name)], { detached: true, stdio: "ignore" });
        if (typeof child?.on === "function") child.on("error", (error) => log("warn", "restart-fallback", String(error?.message ?? error)));
        child?.unref?.();
      } catch (error) {
        log("warn", "restart-fallback", String(error?.message ?? error));
      }
    }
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
      save();
      await replyToJob(job, "丢掉了这个还没开始的排队轮次。");
      return { job: job.id, outcome: "cancelled" };
    }
    if (isFinished(job)) return { outcome: "nothing-to-cancel", job: job.id };
    const ok = await finishStalled({ key: job.key, action: "cancel" });
    return { job: job.id, outcome: ok ? "cancelled" : "nothing-to-cancel" };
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
    return { job: job.id, outcome: ok ? "restarted" : "not-running" };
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
          await notices.emit({ text: command.text, prompt: command.prompt ?? "", reply: command.reply ?? null, title: command.title ?? "", group: command.group ?? "", threadTs: command.threadTs ?? null });
        } else if (command.op === "schedule") {
          const outcome = await scheduleJob(command);
          appendLog({ event: "command-schedule", ...outcome, key: String(command.key ?? "") });
          result = outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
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
        } else if (command.op === "redeliver") {
          const outcome = await redeliver(command);
          appendLog({ event: "command-redeliver", ...outcome });
          result = { ok: true, ...outcome };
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
        writeFileSync(`${file}.result`, JSON.stringify(result), { mode: 0o600 });
      } catch (error) {
        log("warn", "command-result", String(error?.message ?? error));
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

  function runningJobs() {
    const at = now();
    return [...children.keys()]
      .map((key) => {
        const activeId = state.convs[key]?.activeJob;
        const job = activeId ? state.jobs[activeId] : null;
        if (!job) return null;
        const leaseStartedAt = job.lease?.startedAt;
        const created = Date.parse(job.createdAt ?? "");
        const started = Number.isFinite(leaseStartedAt) ? leaseStartedAt : created;
        const from = Number.isFinite(started) ? started : at;
        return { started: from, label: `${job.id}，已跑 ${Math.max(0, Math.round((at - from) / 60_000))} 分钟` };
      })
      .filter(Boolean)
      .sort((a, b) => a.started - b.started)
      .map((item) => ({ label: item.label }));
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

  function relayHead(job) {
    const fields = [`kind=${kindOf(job)}`];
    if (job.inbound?.name) fields.push(`name=${job.inbound.name}`);
    if (job.dueAt) fields.push(`at=${job.dueAt}`);
    if (Number(job.lateMs) > 0) fields.push(`late=${Math.round(Number(job.lateMs) / 1000)}s`);
    return `[relay] ${fields.join(" ")}`;
  }

  function isScheduledLike(job) {
    return isScheduled(job) || kindOf(job) === "wake";
  }

  function buildPrompt(job, entry, full) {
    const inbound = runtimeInbound(job);
    const base = { platform: adapter.name, adapter, inbound };
    if (kindOf(job) === "loop" && job.loop) return prompts.loopRound({ ...base, loop: job.loop });
    if (isScheduledLike(job)) return prompts.scheduled({ ...base, head: relayHead(job), brief: scheduledBrief(job), full });
    if (job.noticeId) {
      const notice = notices.get(job.noticeId);
      if (notice) return prompts.noticeReply({ ...base, notice });
    }
    return prompts.conversation(base);
  }

  function execute(job, entry) {
    const inbound = runtimeInbound(job);
    const full = !hasSession(entry.session);
    if (isScheduledLike(job) || kindOf(job) === "loop") {
      const built = buildPrompt(job, entry, full);
      const render = (prompt) => {
        if (kindOf(job) === "loop" && !String(prompt ?? "").trim()) {
          appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
          job.status = "failed";
          job.error = "empty-prompt";
          job.loopRoundStatus = "failed";
          job.updatedAt = isoNow();
          save();
          return finishRound(job);
        }
        return spawnWorker(job, entry, inbound, prompt, false);
      };
      return typeof built?.then === "function" ? built.then(render) : render(built);
    }
    if (!full) return spawnWorker(job, entry, inbound, inbound.text, false);
    const built = buildPrompt(job, entry, full);
    const run = (prompt) => {
      if (String(prompt ?? "").trim()) return spawnWorker(job, entry, inbound, prompt, true);
      appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
      job.status = "failed";
      job.error = "empty-prompt";
      job.updatedAt = isoNow();
      save();
      return adapter.reply(sendContext(job), prompts.emptyPrompt()).catch((error) => log("error", "empty-prompt", String(error?.message ?? error)));
    };
    if (typeof built?.then === "function") return built.then(run);
    return run(built);
  }

  function armStallTimer(job, key) {
    const timer = setInterval(() => {
      checkStall(job)
        .then(() => checkBudget(job))
        .then(() => checkLoopHealth(job))
        .catch((error) => log("warn", "stall", String(error?.message ?? error)));
    }, stallCheckMs);
    timer.unref?.();
    stallTimers.set(key, timer);
  }

  function disarmStallTimer(key) {
    const timer = stallTimers.get(key);
    if (timer) clearInterval(timer);
    stallTimers.delete(key);
  }

  function startProgress(job) {
    const progressPromise = Promise.resolve(adapter.onProgress?.(ctxOf(job)))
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
  }

  /** A fast turn can finish before `onProgress` resolves; wait for it before removing. */
  async function clearProgress(job) {
    const pending = progressPromises.get(job.id);
    if (pending) await pending.catch(() => null);
    progressPromises.delete(job.id);
    try {
      await adapter.onProgressDone?.(ctxOf(job));
    } catch (error) {
      log("warn", "progress-done", String(error?.message ?? error));
    }
    job.progress = null;
  }

  /** Conversation emoji: accepted → inbox_tray until first content frame. */
  function markTurnWaiting(job) {
    job.waitingFirstFrame = true;
    job.turnWaitingAt = now();
    appendLog({ event: "turn_waiting", job: job.id, key: job.key, session: job.session });
  }

  async function ensureAcceptedReceipt(job) {
    if ((job.receipts ?? []).length) return;
    const inbound = job.inbound ?? runtimeInbound(job);
    if (!inbound?.messageId) return;
    const receipt = await addReceipt(inbound);
    if (!receipt) return;
    job.receipts = [...(job.receipts ?? []), receipt];
    job.updatedAt = isoNow();
    save();
  }

  /** Swap inbox_tray → thinking_face once turn_start / first content arrives. */
  async function markTurnStarted(job) {
    if (job.progress && !job.waitingFirstFrame) {
      job.activity = { at: now(), open: job.activity?.open ?? null };
      return;
    }
    const wasWaiting = Boolean(job.waitingFirstFrame);
    job.waitingFirstFrame = false;
    job.turnStartedAt = now();
    if (wasWaiting) appendLog({ event: "turn_start", job: job.id, key: job.key, session: job.session });
    await dropReceipts(job);
    if (!job.progress) startProgress(job);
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
    if (isQuietAnswer(segment.text)) {
      segment.quiet = true;
      appendLog({ event: "answer-quiet", job: job.id, key: job.key, index: segment.index, chars: segment.text.length });
      return;
    }
    const media = mediaFor({ answer: segment.text });
    const plan = planParts({ answer: media ? media.text : segment.text, parts: [], chunkLimit: adapter.chunkLimit, canEdit: false, media });
    try {
      let sent = 0;
      for (const step of plan) {
        if (step.action === "skip") continue;
        if (step.kind === "media") await adapter.postMedia(sendContext(job), step.files);
        else await replyNow(job, step.text);
        sent += 1;
      }
      appendLog({ event: "answer-sent", job: job.id, key: job.key, index: segment.index, chars: segment.text.length, parts: sent });
    } catch (error) {
      run.undelivered.push(segment.text);
      appendLog({ event: "answer-failed", job: job.id, key: job.key, index: segment.index, error: String(error?.message ?? error) });
    }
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

  function codeFor(text) {
    const body = String(text ?? "");
    if (!body) return null;
    if (body.startsWith(`${EMPTY_RUN_PREFIX} stop=rpc-prompt`)) return "busy";
    if (body.startsWith(`${EMPTY_RUN_PREFIX} stop=rpc-handshake`)) return "worker-down";
    if (body.startsWith(`${EMPTY_RUN_PREFIX} exit=`)) return "worker-exit";
    if (body.startsWith(EMPTY_RUN_PREFIX)) return "empty-run";
    return null;
  }

  function outboundText(job, text, delivered = false) {
    const body = String(text ?? "");
    if (kindOf(job) === "loop") return body || null;
    if (body && !body.startsWith(EMPTY_RUN_PREFIX)) return body;
    if (delivered) return null;
    const code = codeFor(text);
    if (code === "worker-exit") {
      const exit = /exit=([^\s]+)/.exec(body)?.[1] ?? "unknown";
      return `这一轮自己退出了（exit ${exit}）：做完的都在，回一句接着来。`;
    }
    if (code === "worker-down") return "worker 没起来，已记录；再发一次重试。";
    if (code === "busy") return prompts.busyReply();
    if (kindOf(job) === "conversation") return prompts.emptyRunReply();
    return null;
  }

  async function applyWorkerResult(job, entry, inbound, { text, status, started, mode = "print", exit = 0, killed = false, empty = false, delivered = false, quietBody = false }) {
    disarmStallTimer(inbound.key);
    children.delete(inbound.key);
    // A turn that was stopped on purpose still settles: its unfinished text (or an
    // empty-run marker) must not be posted as an answer, and the interrupted status
    // must not be overwritten. Keep the text for the record only.
    if (isFinished(job)) {
      if (text) job.raw = String(text);
      job.updatedAt = isoNow();
      save();
      appendLog({ event: "late-result-dropped", job: job.id, key: inbound.key, chars: String(text ?? "").length, status });
      runtimeInbounds.delete(job.id);
      return;
    }
    appendLog({ event: "done", job: job.id, key: inbound.key, session: entry.session, exit, killed, elapsedMs: now() - started, mode });
    const quiet = kindOf(job) !== "loop" && status === "answered" && (quietBody || isQuietAnswer(text));
    if (quiet || (isScheduled(job) && (empty || (status === "answered" && isQuietBody(text))))) {
      await clearProgress(job);
      job.answer = null;
      job.status = "done";
      job.lease = null;
      if (quiet) job.noop = true;
      job.updatedAt = isoNow();
      save();
      appendLog({ event: "job-empty", job: job.id, key: inbound.key, quiet });
      runtimeInbounds.delete(job.id);
      return;
    }
    const outbound = outboundText(job, text, delivered);
    job.answer = outbound;
    job.raw = String(text ?? "") || null;
    job.code = job.code ?? codeFor(text);
    job.status = status;
    job.lease = null;
    job.updatedAt = isoNow();
    if (kindOf(job) === "loop") {
      job.loopOutput = text;
      job.loopRoundStatus = status;
    }
    save();
    if (kindOf(job) === "loop") await deliverRound(job);
    else await deliver(job);
    await dropReceipts(job);
    if (kindOf(job) === "loop") await finishRound(job);
    runtimeInbounds.delete(job.id);
  }

  function clearIdleTimer(key) {
    const timer = idleTimers.get(key);
    if (timer) clearTimeout(timer);
    idleTimers.delete(key);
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
      chatId: inbound.chatId ?? entry.chatId ?? null,
      replyTo: inbound.replyTo ?? null,
      messageId: inbound.messageId ?? null,
      threadId: inbound.threadId ?? null,
      botId: inbound.botId ?? null,
      authorId: inbound.authorId ?? null,
      channelPost: inbound.channelPost ?? null,
    };
    if (inbound.chatId) entry.chatId = inbound.chatId;
  }

  function deliveryInboundFor(key) {
    const entry = state.convs[key];
    const ctx = entry?.deliveryCtx ?? {};
    return {
      key,
      session: entry?.session ?? key,
      chatId: ctx.chatId ?? entry?.chatId ?? null,
      replyTo: ctx.replyTo ?? null,
      messageId: ctx.messageId ?? null,
      threadId: ctx.threadId ?? null,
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
    job.instanceId = instanceId;
    const worker = workers.get(key);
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
    workers.get(key)?.setWakeBusy?.(true);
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
    const run = { undelivered: [], sending: Promise.resolve() };
    try {
      if (!text || isQuietAnswer(text)) {
        appendLog({ event: "answer-quiet", job: job.id, key, index: 1, chars: text.length });
        job.status = "done";
        job.noop = true;
      } else {
        const segment = { index: 1, text, stopReason: "stop" };
        await sendAnswerSegment(job, segment, run);
        await run.sending;
        if (run.undelivered.length) {
          job.answer = run.undelivered.join("\n\n");
          job.status = "failed";
          job.error = "synthetic-delivery";
        } else {
          job.status = "done";
          job.answer = text;
        }
      }
    } catch (error) {
      job.status = "failed";
      job.error = String(error?.message ?? error);
      appendLog({ event: "synthetic-failed", job: job.id, key, error: job.error });
    } finally {
      running.delete(job.id);
      workers.get(key)?.setWakeBusy?.(false);
      if (entry?.activeJob === job.id) entry.activeJob = null;
      job.updatedAt = isoNow();
      job.elapsedMs = now() - (job.startedAt ?? now());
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
        // A tool boundary ends a message but not the turn: drop the narration so a
        // short settle timer can only ever flush the closing answer.
        if (reason === "toolUse") {
          const buf = syntheticBuffers.get(key);
          if (buf) {
            buf.text = "";
            syntheticBuffers.set(key, buf);
          }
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
      idleTimers.delete(key);
      const probed = await probe(key).catch(() => ({ kind: "stale" }));
      if (probed.kind === "busy") return scheduleIdleClose(key);
      if (keyIsBusy(key)) return scheduleIdleClose(key);
      const worker = workers.get(key);
      if (!worker) return;
      workers.delete(key);
      children.delete(key);
      const binding = poolByKey.get(key);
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
        poolByKey.delete(key);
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
    idleTimers.set(key, timer);
  }

  function workerFactoryFor(kind) {
    if (deps.workerFactory) return deps.workerFactory;
    return createWorkerFactory({ kind });
  }

  function poolFactoryFor(kind) {
    if (deps.poolFactory) return deps.poolFactory;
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
        appendLog({ event: "pool-recycle", poolId, slots: pool.slots.size });
        pool.recycle().catch((error) => log("warn", "pool-recycle", String(error?.message ?? error)));
        pools.delete(poolId);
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

  function workerEnv(key, chain, botId, inbound) {
    return {
      ...process.env,
      PATH: pathWith(ensureRelayShim({ configDir: config.configDir, cliPath: process.argv[1], execPath: process.execPath }), process.env.PATH),
      AGENT_RELAY_KEY: key,
      AGENT_RELAY_SELF_CHAIN: String(chain ?? 0),
      AGENT_RELAY_BOT: botId,
      ...(inbound?.chatId ? { AGENT_RELAY_CHANNEL: String(inbound.chatId) } : {}),
      ...(inbound?.replyTo ? { AGENT_RELAY_THREAD: String(inbound.replyTo) } : {}),
    };
  }

  async function acquirePooledSession(key, session, chain, inbound, kind, bin, resumeSessionId) {
    const existing = poolByKey.get(key);
    if (existing) {
      const pool = pools.get(existing.poolId);
      if (pool && !pool.exited() && pool.slots.has(existing.sessionId)) {
        const worker = pool.sessionWorker(existing.sessionId, key);
        workers.set(key, worker);
        children.set(key, worker);
        attachSessionDelivery(key, worker);
        return worker;
      }
      poolByKey.delete(key);
    }
    let pool = findPoolWithSlot(kind, bin);
    if (!pool) {
      pool = poolFactoryFor(kind)({
        bin,
        cwd: config.cwd,
        env: workerEnv(key, chain, inbound?.botId ?? botIdOfJob({ key, inbound }) ?? "pi", inbound),
        log,
        byKey: poolByKey,
        deps: { spawn, maxSessions: poolOpts.maxSessions, maxAgeMs: poolOpts.maxAgeMs },
      });
      pools.set(pool.id, pool);
      appendLog({ event: "acp-pool-spawn", poolId: pool.id, kind });
    }
    const opened = await pool.open({ resumeSessionId, key });
    const worker = pool.sessionWorker(opened.sessionId, key);
    workers.set(key, worker);
    children.set(key, worker);
    attachSessionDelivery(key, worker);
    if (!state.convs[key]) state.convs[key] = { session: key };
    if (state.convs[key].harnessSessionId !== opened.sessionId) {
      state.convs[key].harnessSessionId = opened.sessionId;
      save();
      appendLog({
        event: "acp-session",
        key,
        sessionId: opened.sessionId,
        poolId: opened.poolId,
        resumed: Boolean(resumeSessionId),
        kind,
      });
    }
    sweepPoolAge();
    return worker;
  }

  async function acquireWorker(key, session, chain, inbound = null) {
    clearIdleTimer(key);
    let worker = workers.get(key);
    if (worker && !worker.exited()) return worker;
    if (worker) workers.delete(key);
    const botId = inbound?.botId ?? botIdOfJob({ key, inbound }) ?? "pi";
    const bot = adapter.bots?.[botId];
    const bin = bot?.worker?.bin ?? adapter.piBin;
    const kind = workerKindFromBin(bin);
    const resumeSessionId =
      kind === "grok" || kind === "opencode" ? state.convs?.[key]?.harnessSessionId ?? null : null;
    const resumeSessionFile = kind === "omp" ? state.convs?.[key]?.harnessSessionFile ?? null : null;

    if (poolOpts.enabled && isPoolableKind(kind) && !deps.workerFactory) {
      return acquirePooledSession(key, session, chain, inbound, kind, bin, resumeSessionId);
    }

    worker = workerFactoryFor(kind)({
      bin,
      session,
      cwd: config.cwd,
      env: workerEnv(key, chain, botId, inbound),
      log,
      deps: { spawn },
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(resumeSessionFile ? { resumeSessionFile } : {}),
    });
    workers.set(key, worker);
    children.set(key, worker);
    attachSessionDelivery(key, worker);
    const snapshot = await worker.state();
    if (kind === "pi" && snapshot?.sessionId && snapshot.sessionId !== session) {
      const file = sessionFileFor(session);
      if (file) await worker.command("switch_session", { sessionPath: file });
      else await worker.command("new_session", {});
    }
    if ((kind === "grok" || kind === "opencode") && snapshot?.sessionId) {
      if (!state.convs[key]) state.convs[key] = { session: key };
      if (state.convs[key].harnessSessionId !== snapshot.sessionId) {
        state.convs[key].harnessSessionId = snapshot.sessionId;
        save();
        appendLog({ event: "acp-session", key, sessionId: snapshot.sessionId, resumed: Boolean(resumeSessionId), kind });
      }
    }
    if (kind === "omp" && snapshot?.sessionFile) {
      if (!state.convs[key]) state.convs[key] = { session: key };
      if (state.convs[key].harnessSessionFile !== snapshot.sessionFile) {
        state.convs[key].harnessSessionFile = snapshot.sessionFile;
        save();
        appendLog({ event: "omp-session", key, sessionFile: snapshot.sessionFile, resumed: Boolean(resumeSessionFile) });
      }
    }
    return worker;
  }

  function runRpcJob(job, entry, inbound, prompt, full) {
    const key = inbound.key;
    const started = now();
    return (async () => {
      let worker;
      try {
        worker = await acquireWorker(key, entry.session, job.chain, inbound);
      } catch (error) {
        log("error", "rpc-handshake", String(error?.message ?? error));
        scheduleIdleClose(key);
        return applyWorkerResult(job, entry, inbound, {
          text: `[无输出] stop=rpc-handshake\n${String(error?.message ?? error)}`,
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      const run = { text: "", stopReason: null, segments: [], undelivered: [], sending: Promise.resolve(), index: 0 };
      const deliverSegments = kindOf(job) === "conversation";
      let settle;
      const settled = new Promise((resolve) => (settle = resolve));
      clearSyntheticBuffer(key);
      rememberDeliveryCtx(key, inbound);
      const onJobEvent = (record) => {
        if (record.type === "agent_settled") {
          clearTurnWaiting(job);
          settle({ aborted: Boolean(record.aborted) });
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
          if (reason && reason !== "toolUse") {
            run.text = text;
            run.stopReason = reason;
          }

          if (!isAnswerSegment(reason, text)) return;
          run.index += 1;
          const segment = { index: run.index, text, stopReason: reason };
          run.segments.push(segment);
          appendLog({ event: "answer-segment", job: job.id, key: job.key, index: segment.index, chars: text.length, stopReason: reason });
          if (reason === "length") appendLog({ event: "answer-truncated", job: job.id, key: job.key, index: segment.index });
          if (!deliverSegments) return;
          run.sending = run.sending.then(() => sendAnswerSegment(job, segment, run));
        }
      };
      sessionJobHandlers.set(key, onJobEvent);
      const offExit = worker.onExit(({ code, signal }) => settle({ exit: true, code, signal }));
      children.set(key, worker);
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
      // Conversation: inbox_tray until turn_start (ACP also emits turn_waiting for firstFrameMs).
      // Notice/loop keep thinking_face immediately. Do not set waitingFirstFrame here — only
      // the turn_waiting event does, so RPC/pi stall fallback (lease start) stays unchanged.
      if (kindOf(job) === "conversation") {
        await ensureAcceptedReceipt(job);
      } else {
        startProgress(job);
      }

      let disposition = "started";
      try {
        disposition = await worker.prompt(expandAttachments({ prompt, attachments: inbound.attachments }));
      } catch (error) {
        if (isBusyError(error)) return deferJob(job, started);
        sessionJobHandlers.delete(key);
        offExit();
        scheduleIdleClose(key);
        return applyWorkerResult(job, entry, inbound, {
          text: `[无输出] stop=rpc-prompt\n${String(error?.message ?? error)}`,
          status: "failed",
          started,
          mode: "rpc",
        });
      }

      if (disposition === "busy") {
        sessionJobHandlers.delete(key);
        offExit();
        return deferJob(job, started);
      }
      const outcome = disposition === "handled" ? { handled: true } : await settled;
      await run.sending;
      // Drop the job handler but keep the durable session delivery listener for auto-wake.
      sessionJobHandlers.delete(key);
      offExit();
      scheduleIdleClose(key);
      const note = notes.get(key);
      notes.delete(key);
      await drainUnconsumedSteers(job, worker);
      if (note) return applyWorkerResult(job, entry, inbound, { text: note, status: "cancelled", started, mode: "rpc" });
      if (outcome.handled) return applyWorkerResult(job, entry, inbound, { text: "[无输出] stop=handled", status: "answered", started, mode: "rpc", empty: true });
      if (outcome.exit) {
        const tail = worker.stderrTail().trim().split("\n").slice(-10).join("\n");
        const text = `[无输出] exit=${outcome.code ?? "signal"}${tail ? `\n${tail}` : ""}`;
        return applyWorkerResult(job, entry, inbound, { text, status: "failed", started, mode: "rpc", exit: outcome.code ?? null, killed: true });
      }
      const pendingAnswer = run.undelivered.join("\n\n");
      const deliveredSegments = deliverSegments && run.segments.length > 0;
      const quietSegments = deliveredSegments && run.segments.every((segment) => segment.quiet);
      if (outcome.aborted || run.stopReason === "error") {
        return applyWorkerResult(job, entry, inbound, {
          text: pendingAnswer || (deliveredSegments ? null : run.text || `[无输出] stop=${run.stopReason ?? "aborted"}`),
          status: "failed",
          started,
          mode: "rpc",
          delivered: deliveredSegments,
        });
      }
      if (pendingAnswer) return applyWorkerResult(job, entry, inbound, { text: pendingAnswer, status: "answered", started, mode: "rpc" });
      if (deliveredSegments) return applyWorkerResult(job, entry, inbound, { text: null, status: "answered", started, mode: "rpc", delivered: true, quietBody: quietSegments });
      if (!run.text) return applyWorkerResult(job, entry, inbound, { text: `[无输出] stop=${run.stopReason ?? "stop"}`, status: "answered", started, mode: "rpc", empty: true });
      return applyWorkerResult(job, entry, inbound, { text: run.text, status: "answered", started, mode: "rpc" });
    })();
  }

  function isBusyError(error) {
    return /already processing|rpc-timeout prompt/i.test(String(error?.message ?? error));
  }

  function deferJob(job, started) {
    const attempts = Number(job.attempts ?? 1);
    appendLog({ event: "deferred", job: job.id, key: job.key, attempts });
    if (attempts >= DEFER_MAX_ATTEMPTS) {
      job.code = "busy";
      return applyWorkerResult(job, state.convs[job.key], runtimeInbound(job), {
        text: null,
        status: "failed",
        started,
        mode: "rpc",
      });
    }
    job.status = "queued";
    job.waitFor = "settled";
    job.attempts = attempts + 1;
    job.retryAt = now() + DEFER_RETRY_MS;
    job.lease = null;
    job.updatedAt = isoNow();
    if (state.convs[job.key]?.activeJob === job.id) state.convs[job.key].activeJob = null;
    save();
    return job;
  }

  async function drainUnconsumedSteers(job, worker) {
    const pending = (job.steers ?? []).filter((steer) => !steer.consumed);
    if (!pending.length) return;
    let snapshot = null;
    try {
      snapshot = await worker.state();
    } catch (error) {
      log("warn", "steer-state", String(error?.message ?? error));
    }
    if (!snapshot || !snapshot.pendingMessageCount) {
      for (const steer of pending) steer.consumed = true;
      save();
      return;
    }
    try {
      await worker.command("clear_queue");
    } catch (error) {
      log("warn", "steer-clear", String(error?.message ?? error));
    }
    for (const steer of pending) steer.consumed = true;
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
    if (typeof adapter.postMedia !== "function") return null;
    const media = extractMedia(job.answer ?? "");
    return media.files.length || media.invalid.length ? media : null;
  }

  function conversationTarget(key) {
    if (!key) return null;
    const entry = state.convs[key];
    if (entry?.messageId) return { messageId: String(entry.messageId), chatId: entry.chatId ?? null };
    const noticePrefix = "notice-";
    if (String(key).startsWith(noticePrefix)) {
      const messageId = state.notices?.[String(key).slice(noticePrefix.length)]?.messageId;
      if (messageId) return { messageId: String(messageId), chatId: entry?.chatId ?? null };
    }
    return null;
  }

  function deliveryTarget(job) {
    const bound = job.inbound?.boundKey;
    if (!bound) return job.inbound?.replyTo ?? null;
    const recorded = conversationTarget(bound);
    if (recorded) return recorded.messageId;
    return typeof adapter.resolveThread === "function" ? adapter.resolveThread(bound) : null;
  }

  function sendContext(job) {
    const ctx = ctxOf(job);
    const bound = job.inbound?.boundKey ? conversationTarget(job.inbound.boundKey) : null;
    return {
      ...ctx,
      chatId: ctx.chatId ?? bound?.chatId ?? state.convs?.[job.key]?.chatId ?? null,
      replyTo: ctx.replyTo ?? deliveryTarget(job),
    };
  }

  async function deliverParts(job) {
    const canEdit = typeof adapter.edit === "function";
    const canLocate = typeof adapter.locateReply === "function";
    const media = mediaFor(job);
    if (job.answer == null && !media) return;
    const plan = planParts({ answer: media ? media.text : job.answer ?? "", parts: job.parts, chunkLimit: adapter.chunkLimit, canEdit, media });
    for (const step of plan) {
      if (step.action === "skip") continue;
      try {
        if (step.action === "locate-or-send") {
          const located = canLocate ? await adapter.locateReply(sendContext(job), { text: step.text, since: step.since }) : null;
          if (located) {
            job.parts = [...job.parts.filter((part) => part.i !== step.i), { i: step.i, messageId: String(located), hash: hashOf(step.text), sentAt: isoNow(), located: true }];
            job.updatedAt = isoNow();
            save();
            appendLog({ event: "delivery-located", job: job.id, key: job.key, part: step.i, messageId: String(located) });
            continue;
          }
          appendLog({ event: canLocate ? "delivery-locate-missed" : "delivery-no-locator", job: job.id, key: job.key, part: step.i });
        }
        if (step.kind === "media") {
          await adapter.postMedia(sendContext(job), step.files);
          job.parts = [...job.parts.filter((part) => part.i !== step.i), { i: step.i, kind: "media", messageId: null, hash: step.hash, sentAt: isoNow() }];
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
        appendLog({ event: "delivery-failed", job: job.id, key: job.key, attempt, part: uncertainPartOf(job), retryable: isRetryable(error), error: String(error?.message ?? error) });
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
      canEdit: typeof adapter.edit === "function",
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

  function undeliveredText(job) {
    const missing = missingParts(job);
    const what =
      missing.length === 0
        ? ""
        : missing.includes("media") && missing.includes("text")
          ? "回复和它的图片附件"
          : missing.includes("media")
            ? "图片附件"
            : "回复";
    if (!what) return "";
    return `上一轮没送到：${what}（${job.deliveryError ?? "平台连接失败"}）。正文还在，跑 \`agent-relay job redeliver ${job.key}\` 重发。`;
  }

  async function announceUndelivered(job) {
    const text = undeliveredText(job);
    if (!text) {
      appendLog({ event: "delivery-gave-up", job: job.id, key: job.key, notified: false, note: "nothing-missing" });
      return;
    }
    try {
      await notices.emit({ text, group: SYSTEM_GROUP, botId: botIdOfJob(job) });
      appendLog({ event: "delivery-gave-up", job: job.id, key: job.key, notified: true, missing: missingParts(job).join(",") });
    } catch (error) {
      appendLog({ event: "delivery-notice-failed", job: job.id, key: job.key, error: String(error?.message ?? error) });
    }
  }

  function startJob(job) {
    const entry = state.convs[job.key] ?? { session: job.session, rootText: job.inbound.rootText, lastMsgTs: null, messageId: null, activeJob: null };
    entry.chatId = job.inbound.chatId ?? entry.chatId ?? null;
    entry.activeJob = job.id;
    state.convs[job.key] = entry;
    job.status = "running";
    job.instanceId = instanceId;
    job.lease = { pid: null, startTicks: null, startedAt: now() };
    job.updatedAt = isoNow();
    running.add(job.id);
    save();
    execute(job, entry)
      .catch((error) => {
        log("error", "execute", String(error?.message ?? error));
        job.status = "failed";
        job.error = String(error?.message ?? error);
      })
      .finally(async () => {
        running.delete(job.id);
        job.elapsedMs = now() - roundStartedAt(job);
        if (entry.activeJob === job.id) entry.activeJob = null;
        await dropReceipts(job);
        job.updatedAt = isoNow();
        runtimeInbounds.delete(job.id);
        save();
        drainInbox();
      });
  }

  async function probe(key) {
    const worker = workers.get(key);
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

  function keyIsBusy(key) {
    const activeId = state.convs[key]?.activeJob;
    if (!activeId) return false;
    const holder = state.jobs[activeId];
    return Boolean(holder) && !isFinished(holder);
  }

  function drainInbox() {
    while (running.size < adapter.maxWorkers) {
      const index = state.inbox.findIndex((id) => {
        const job = state.jobs[id];
        if (!job || job.status !== "queued") return false;
        if (job.waitFor === "settled") return false;
        return !keyIsBusy(job.key);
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
      try {
        await adapter.reply(sendContext(job), prompts.interrupt());
      } catch (error) {
        log("error", "interrupt-reply", String(error?.message ?? error));
      }
      job.noticeSent = true;
    }
    await clearProgress(job);
    clearTurnWaiting(job);
    clearSyntheticBuffer(job.key);
    await dropReceipts(job);
    job.status = isScheduled(job) ? "cancelled" : "interrupted";
    job.error = isScheduled(job) ? "interrupted" : job.error;
    job.lease = null;
    job.answer = undefined;
    job.progress = null;
    job.updatedAt = isoNow();
    save();
    appendLog({ event: "interrupted", job: job.id, key: job.key });
  }

  async function recover() {
    migrateScheduledPrompts();
    const canEdit = typeof adapter.edit === "function";
    let touched = 0;
    /** Orphan pooled process pids — SIGTERM once after jobs are interrupted (C-7 / AC-10). */
    const orphanPoolPids = new Set();
    for (const job of Object.values(state.jobs)) {
      try {
        if (isFinished(job) || job.status === "interrupted") {
          if (state.inbox.includes(job.id)) state.inbox = state.inbox.filter((id) => id !== job.id);
          // A job finished in a crash window leaves its progress mark and its steer receipts on
          // messages no later turn touches; this start is the last chance to take them off.
          if (job.progress || (job.receipts ?? []).length) {
            if (job.progress) {
              try {
                await adapter.onProgressDone?.(ctxOf(job));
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
        const action = nextAction(job, { canEdit, chunkLimit: adapter.chunkLimit, media: mediaFor(job), readStartTicks, probeAlive });
        if (action.type === "none") continue;
        if (action.type === "rerun") {
          if (!state.inbox.includes(job.id)) state.inbox.push(job.id);
          touched += 1;
          continue;
        }
        if (action.type === "interrupt-pooled") {
          // Do not kill shared pid per job; collect once for orphan SIGTERM.
          if (action.pid) orphanPoolPids.add(action.pid);
          await interrupt(job);
          touched += 1;
          continue;
        }
        if (action.type === "reap-then-interrupt") {
          await reapWorker(action.pid);
          await interrupt(job);
          touched += 1;
          continue;
        }
        if (action.type === "interrupt") {
          await interrupt(job);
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
      notices
        .emit({ text: `${loop.id} 用的是已移除的 every / at schedule，已暂停；用 --cron 重建后再 loop resume。`, title: NOTICE_TITLES.pause, group: SYSTEM_GROUP })
        .catch((error) => log("warn", "legacy-schedule-notice", String(error?.message ?? error)));
    }
    save();
    log("warn", "legacy-schedule-paused", legacy.map((loop) => loop.id).join(","));
    return legacy.length;
  }

  // A restart that was asked for and never denied ends here, on the next start — even
  // when no boot notice is posted (the boot id survives a service restart, so the
  // notice only fires after a reboot; the slot must close either way).
  function closeRestartSlot() {
    const req = state.restart;
    if (!req || req.status !== "stopping") return null;
    req.status = "done";
    req.completedAt = isoNow();
    appendLog({ event: "restart-done", request: req.seq, waitedMs: req.waitedMs ?? 0, finished: req.finishedJobs ?? 0 });
    save();
    return req;
  }

  function restartLineFor(req) {
    if (!req) return "";
    const waited = Math.max(0, Math.round((Number(req.waitedMs) || 0) / 60_000));
    return `重启请求 ${req.seq} 完成（等了 ${waited} 分钟，${Number(req.finishedJobs) || 0} 轮跑完）`;
  }

  async function onReady() {
    const pending = closeRestartSlot();
    if (adapter.bootNotice === false) return false;
    const bootId = readBootIdImpl();
    if (!bootId) {
      log("warn", "boot-notice", "no-boot-id");
      return false;
    }
    if (!shouldAnnounceBoot(state.meta.bootNotice?.bootId, bootId)) return false;
    const at = new Date(now());
    try {
      const notice = await notices.emit({ text: bootNoticeText(at, localStamp, { restartLine: restartLineFor(pending) }), title: NOTICE_TITLES.boot, group: SYSTEM_GROUP });
      state.meta.bootNotice = { bootId, at: at.toISOString(), noticeId: notice.id };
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

  function findJobByDedupe(dedupe) {
    const id = state.seen?.[dedupe];
    if (id && state.jobs[id]) return state.jobs[id];
    return Object.values(state.jobs ?? {}).find((job) => job.inbound?.dedupeId === dedupe) ?? null;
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

  async function scheduleJob({ key, name, prompt, dueAt, join = false, graceMs = DEFAULT_GRACE_MS } = {}) {
    if (typeof adapter.selfContext !== "function") return { rejected: "platform" };
    if (!NAME_PATTERN.test(String(name ?? ""))) return { rejected: "name-invalid" };
    if (!state.convs[key]) return { rejected: "unknown-key" };
    const body = String(prompt ?? "").trim();
    if (!body) return { rejected: "empty-prompt" };
    if (Buffer.byteLength(body) > PROMPT_MAX_BYTES) return { rejected: "too-long" };
    if (state.seen?.[name] || existsSync(promptPathFor(name))) return { rejected: "name-taken" };
    if (recentlyScheduled(key) >= RUNAWAY_PER_HOUR) return { rejected: "runaway" };
    const parsed = Date.parse(dueAt ?? "");
    const at = Number.isFinite(parsed) ? parsed : now();
    const context = adapter.selfContext(key);
    if (!context) return { rejected: "platform" };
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
    if (at <= now()) {
      if (join) {
        const steered = await steerIntoRunning(inbound, join ? "wake" : "scheduled");
        if (steered) return steered;
      }
      if (running.size >= adapter.maxWorkers && state.inbox.length >= adapter.queueDepth) return { rejected: "queue-full" };
      const started = acceptJob(inbound);
      started.kind = join ? "wake" : "scheduled";
      started.chain = caller.depth;
      started.dueAt = isoAt(at);
      started.expiresAt = isoAt(at + graceMs);
      save();
      appendLog({ event: "job-started", job: started.id, key, chain: started.chain });
      drainInbox();
      return { job: started.id };
    }

    const job = createJob(state, inbound, isoNow);
    job.kind = join ? "wake" : "scheduled";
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
    save();
    appendLog({ event: "job-cancelled", job: job.id, key: job.key, name });
    return { job: job.id };
  }

  function loopLastLine(loop) {
    const at = Date.parse(loop.lastRunAt ?? "");
    if (!Number.isFinite(at)) return "这是第一轮。";
    return `${localStamp(at)} ${loop.lastOutcome ?? "-"}（${loop.lastRunId ?? "-"}）`;
  }

  function openRoundJob(loop) {
    const jobId = state.seen?.[loop.lastRunId];
    if (!jobId || jobId === "legacy") return null;
    const job = state.jobs?.[jobId];
    return job && !isFinished(job) ? job : null;
  }

  async function runLoopRound(loop, { trigger = "tick" } = {}) {
    const at = now();
    const round = Number(loop.lastRound ?? 0) + 1;
    const runId = roundKeyFor(loop.id, round);
    const header = roundTitle(loop, round);
    const lateMs = loopLateMs(loop, at);
    const source = resolveLoopPrompt(loop);
    const ownerBot = loopBotId(loop);
    const job = acceptJob({
      key: runId,
      session: adapter.sessionFor(runId, ownerBot),
      dedupeId: runId,
      text: header,
      rootText: header,
      chatId: null,
      messageId: null,
      threadId: null,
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
      promptFile: loop.promptFile ?? null,
      last: loopLastLine(loop),
      trigger,
      lateMs,
      botId: ownerBot,
    };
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
      save();
      appendLog({ event: "prompt-source", loop: loop.id, runId, error: source.error, path: loop.promptFile ?? null });
      await finishRound(job);
      return job;
    }
    drainInbox();
    return job;
  }

  function isQuietBody(text) {
    const body = String(text ?? "");
    if (!body.trim()) return true;
    if (body.trim().startsWith(EMPTY_RUN_PREFIX)) return true;
    return isQuietAnswer(body);
  }

  // The quiet word on its own is not a message, wherever it is written: a loop
  // round, a scheduled turn, or a reply in a conversation. A body that is blank
  // or the kernel's own marker is not "quiet" here — those have their own
  // fallbacks (`emptyRunReply`, the exit/busy receipts).
  function isQuietAnswer(text) {
    const body = String(text ?? "").trim();
    if (!body || body.startsWith(EMPTY_RUN_PREFIX)) return false;
    return body.replace(QUIET_DECORATION, "").trim().toUpperCase() === QUIET_WORD;
  }

  async function deliverRound(job) {
    const text = String(job.answer ?? "").trim();
    if (isQuietBody(text)) {
      job.status = "done";
      job.noop = true;
      job.answer = undefined;
      job.updatedAt = isoNow();
      save();
      appendLog({ event: "round-noop", job: job.id, key: job.key, bytes: Buffer.byteLength(text) });
      return job.status;
    }
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      try {
        const notice = await notices.emit({
          text,
          title: roundTitle(job.loop, job.loop.round),
          group: LOOP_GROUP,
          botId: botIdOfJob(job),
        });
        job.noticeId = notice.id;
        job.parts = [{ i: 0, messageId: notice.messageId ?? null, hash: hashOf(text), sentAt: isoNow() }];
        const entry = state.convs[job.key];
        if (entry) {
          if (notice.messageId) entry.messageId = String(notice.messageId);
          if (notice.chatId) entry.chatId = String(notice.chatId);
        }
        job.status = "done";
        job.answer = undefined;
        job.updatedAt = isoNow();
        save();
        return job.status;
      } catch (error) {
        log("warn", "round-deliver", `attempt=${attempt}`, String(error?.message ?? error));
        job.deliveryAttempts = attempt;
        job.deliveryFailedAt = isoNow();
        if (attempt < MAX_DELIVERY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, deliveryBackoff[Math.min(attempt - 1, deliveryBackoff.length - 1)] ?? 0));
      }
    }
    job.status = "failed";
    job.error = job.error ?? "reply-failed";
    job.updatedAt = isoNow();
    save();
    return job.status;
  }

  async function finishRound(job) {
    const loop = state.loops?.[job.loop?.id];
    const runId = roundKeyFor(job.loop.id, job.loop.round);
    const messageId = job.parts?.[0]?.messageId ?? null;
    const roundOk = job.loopRoundStatus !== "failed";
    const noop = Boolean(job.noop);
    const delivered = job.status === "done" && !noop;
    const outcome = noop && roundOk ? "noop" : roundOk && delivered && messageId ? "ok" : "failed";
    if (outcome === "failed" && !job.error) job.error = roundOk ? (delivered ? "no-message-id" : "reply-failed") : job.loopRoundStatus ?? "failed";
    if (loop) {
      loop.lastMessageId = messageId;
      loop.lastOutcome = outcome;
      loop.failStreak = outcome === "failed" ? Number(loop.failStreak ?? 0) + 1 : 0;
      if (loop.failStreak >= 3 && loop.state === "armed") {
        loop.state = "paused";
        notices
          .emit({ text: `${loop.id} 连续 ${loop.failStreak} 轮失败，已暂停：${job.error ?? outcome}`, title: NOTICE_TITLES.pause, group: SYSTEM_GROUP })
          .catch((error) => log("warn", "loop-pause-notice", String(error?.message ?? error)));
      }
    }
    appendRound(loopHistoryDir, job.loop.id, {
      runId,
      loopId: job.loop.id,
      round: job.loop.round,
      at: isoNow(),
      trigger: job.loop.trigger,
      jobId: job.id,
      key: job.key,
      messageId,
      outcome,
      error: job.error ?? null,
      lateMs: job.loop.lateMs ?? 0,
      output: truncateOutput(job.loopOutput ?? ""),
    });
    save();
  }

  async function handleBoundReply(inbound, key) {
    const keyed = { ...inbound, key, session: adapter.sessionFor(key), rootText: state.convs[key]?.rootText ?? inbound.text };
    // A reply in a notice's thread is still a word to the turn that thread belongs to:
    // while that turn runs it interjects, instead of queueing a second job behind it.
    if (await replaceRunningTurn(keyed)) {
      // Falls through to a job of its own.
    } else if (await deliveredAsSteer(keyed)) {
      appendLog({ event: "bound-steer", job: state.seen[inbound.dedupeId] ?? null, key });
      return "steered";
    }
    const job = acceptJob(keyed);
    if (running.size >= adapter.maxWorkers && state.inbox.length > adapter.queueDepth) {
      state.inbox = state.inbox.filter((id) => id !== job.id);
      job.status = "failed";
      job.error = "queue-full";
      job.updatedAt = isoNow();
      delete state.seen[keyed.dedupeId];
      save();
      log("ignore", "queue-full", job.id);
      return "busy";
    }
    appendLog({ event: "bound-reply", job: job.id, key });
    drainInbox();
    return "accepted";
  }

  function throttleNotice() {
    const at = Date.parse(state.meta.loopThrottleAt ?? "");
    if (Number.isFinite(at) && now() - at < 3_600_000) return;
    state.meta.loopThrottleAt = isoAt(now());
    save();
    notices
      .emit({ text: `本平台这一小时的 loop 轮数已到上限（${LOOP_ROUNDS_PER_HOUR}），后面的轮次跳过。`, title: NOTICE_TITLES.throttle, group: SYSTEM_GROUP })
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
        throttleNotice();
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

  async function applyLoopCommand(command) {
    const op = String(command.op ?? "");
    const loops = state.loops;
    const platform = platformOfLoopId(command.id);
    if (op === "loop-create") {
      const id = String(command.id ?? "");
      if (!isLoopId(id) || platformOfLoopId(id) !== adapter.name) return { op, refused: "bad-loop-id" };
      const promptFile = String(command.promptFile ?? "").trim();
      const allowInline = Boolean(command.promptInline);
      const refused =
        validateSchedule({ cron: command.cron }) ??
        validateLoopTitle(command.title) ??
        validateLoopPromptSource({ id, prompt: command.prompt, promptFile, configDir: config.configDir, allowInline });
      if (refused) return { op, refused };
      if (loops[id]) return { op, refused: "duplicate", id };
      if (activeLoopCount(loops) >= 20) return { op, refused: "too-many-loops" };
      const botId = String(command.botId ?? "").trim();
      if (!botId) return { op, refused: "bot-required" };
      loops[id] = createLoop({
        id,
        prompt: command.prompt,
        promptFile,
        promptInline: allowInline,
        cron: command.cron ?? null,
        title: command.title ?? null,
        botId,
        createdBy: command.createdBy ?? null,
        nowIso: isoNow(),
      });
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
    if (op === "loop-state") {
      const next = String(command.state ?? "");
      if (!["armed", "paused", "deleted"].includes(next)) return { op, refused: "bad-state" };
      loop.state = next;
      if (next === "armed") loop.failStreak = 0;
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
      if (command.promptFile !== undefined || command.prompt !== undefined) {
        const promptFile = String(command.promptFile ?? "").trim();
        const allowInline = Boolean(command.promptInline);
        const refused = validateLoopPromptSource({ id: loop.id, prompt: command.prompt, promptFile, configDir: config.configDir, allowInline });
        if (refused) return { op, refused };
        if (promptFile) {
          loop.promptFile = promptFile;
          loop.prompt = "";
          loop.promptInline = false;
        } else {
          loop.promptFile = null;
          loop.prompt = String(command.prompt ?? "").trim();
          loop.promptInline = Boolean(loop.prompt);
        }
      }
      if (command.title !== undefined) {
        const refused = validateLoopTitle(command.title);
        if (refused) return { op, refused };
        loop.title = normalizeLoopTitle(command.title);
      }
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
      if (keyIsBusy(job.key)) continue;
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
        appendLog({ event: "job-expired", job: job.id, key: job.key, due: job.dueAt });
        touched += 1;
        continue;
      }
      if (job.kind === "wake") {
        const steered = await steerIntoRunning({ ...job.inbound, key: job.key, kind: "wake" }, "wake");
        if (steered) {
          job.status = "done";
          job.answer = null;
          job.mergedInto = steered.job;
          job.updatedAt = isoNow();
          appendLog({ event: "job-merged", job: job.id, key: job.key, into: steered.job });
          touched += 1;
          continue;
        }
      }
      if (keyIsBusy(job.key)) {
        if (!job.waitLoggedAt) {
          job.waitLoggedAt = isoNow();
          appendLog({ event: "job-waiting-key", job: job.id, key: job.key, lateMs: now() - due });
          touched += 1;
        }
        continue;
      }
      job.status = "queued";
      job.lateMs = now() - due;
      job.waitLoggedAt = undefined;
      job.updatedAt = isoNow();
      if (!state.inbox.includes(job.id)) state.inbox.push(job.id);
      appendLog({ event: "job-due", job: job.id, key: job.key, lateMs: job.lateMs, chain: job.chain });
      touched += 1;
    }
    if (touched) save();
    drainInbox();
    return touched;
  }

  async function handleNoticeReply(inbound, notice) {
    // A loop round's legacy binding must not pull a reply back into that finished
    // round: results are handovers now. An explicit CLI binding to a conversation
    // key still steers that conversation.
    const legacyRound = /-r\d+$/.test(String(notice.reply?.key ?? ""));
    if (notice.reply?.mode === "conversation" && notice.reply.key && !legacyRound) return handleBoundReply(inbound, notice.reply.key);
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
    const job = acceptJob(keyed, { notice });
    if (running.size >= adapter.maxWorkers && state.inbox.length > adapter.queueDepth) {
      state.inbox = state.inbox.filter((id) => id !== job.id);
      job.status = "failed";
      job.error = "queue-full";
      job.updatedAt = isoNow();
      delete state.seen[keyed.dedupeId];
      save();
      log("ignore", "queue-full", job.id);
      try {
        await adapter.reply(runtimeInbound(job), "当前繁忙：已有任务在跑且排队已满，稍后再发一次。");
      } catch (error) {
        log("error", "busy-reply", String(error?.message ?? error));
      }
      return "busy";
    }
    drainInbox();
    return "accepted";
  }

  async function steerTarget(inbound) {
    if (!allowsJoin(inbound)) return null;
    const worker = workers.get(inbound.key);
    if (!worker || worker.exited()) return null;
    const activeId = state.convs[inbound.key]?.activeJob;
    const active = activeId ? state.jobs[activeId] : null;
    if (!active || isFinished(active)) return null;
    const snapshot = await probe(inbound.key);
    return snapshot.kind === "busy" ? { worker, job: active } : null;
  }

  async function addReceipt(inbound) {
    if (typeof adapter.addReceipt !== "function") return null;
    try {
      const receipt = await adapter.addReceipt({ messageId: inbound.messageId ?? null, chatId: inbound.chatId ?? null, threadId: inbound.threadId ?? null });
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
        // The channel travels with the receipt: by now the job's inbound context is gone,
        // and a platform's fallback channel is its default group, not this message's.
        await adapter.removeReceipt?.({ messageId: receipt.messageId ?? null, chatId: receipt.chatId ?? job.inbound?.chatId ?? null, receipt });
      } catch (error) {
        log("warn", "receipt-remove", String(error?.message ?? error));
      }
    }
  }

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
    const worker = workers.get(inbound.key);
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
    const payload = expandAttachments({ prompt: inbound.text, attachments: inbound.attachments });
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
    const receipt = await addReceipt(inbound);
    target.job.steers = [...(target.job.steers ?? []), { ts: inbound.dedupeId, messageId: inbound.messageId ?? null, at: isoNow(), text: inbound.text, chars: String(inbound.text ?? "").length, disposition, consumed: false }];
    if (receipt) {
      target.job.receipts = [...(target.job.receipts ?? []), receipt];
      if (isFinished(target.job)) await dropReceipts(target.job);
    }
    target.job.updatedAt = isoNow();
    save();
    appendLog({ event: "steer", job: target.job.id, key: inbound.key, chars: String(inbound.text ?? "").length, disposition });
    return true;
  }

  async function handle(inbound) {
    if (adapter.allowedUser && inbound.authorId && inbound.authorId !== adapter.allowedUser && !inbound.relayed) {
      log("ignore", "author", inbound.authorId);
      return "ignored";
    }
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
    const live = workers.get(inbound.key);
    const probed = live && !live.exited() ? await probe(inbound.key) : { kind: "absent" };
    if (probed.kind === "busy") job.waitFor = "settled";
    if (running.size >= adapter.maxWorkers && state.inbox.length > adapter.queueDepth) {
      state.inbox = state.inbox.filter((id) => id !== job.id);
      job.status = "failed";
      job.error = "queue-full";
      job.updatedAt = isoNow();
      delete state.seen[inbound.dedupeId];
      save();
      log("ignore", "queue-full", job.id);
      try {
        await adapter.reply(runtimeInbound(job), "当前繁忙：已有任务在跑且排队已满，稍后再发一次。");
      } catch (error) {
        log("error", "busy-reply", String(error?.message ?? error));
      }
      return "busy";
    }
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

  function terminate(key, note, { graceMs = stallGraceMs } = {}) {
    const child = children.get(key);
    if (!child) return Promise.resolve("absent");
    notes.set(key, note);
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
        if (!children.has(key)) finish("soft");
      }, 250);
      const timer = setTimeout(() => {
        if (!children.has(key)) return finish("soft");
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

  function cancel(key, note = "已按指令终止本轮") {
    if (!children.has(key)) return false;
    terminate(key, note).catch((error) => log("warn", "cancel-stop", String(error?.message ?? error)));
    return true;
  }

  return {
    state,
    save,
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
      const jobs = pruneState(state, now());
      if (jobs) save();
      try {
        const pruned = adapter.prune?.();
        if (pruned && typeof pruned.catch === "function") pruned.catch((error) => log("warn", "prune", String(error?.message ?? error)));
      } catch (error) {
        log("warn", "prune", String(error?.message ?? error));
      }
      return { logs, jobs, roundsHistory };
    },
    log,
  };
}
