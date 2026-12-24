import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createJob, isFinished, kindOf } from "../domain/jobs/model.ts";
import { messageText } from "../domain/replies.ts";
import { canonicalPromptPath, loopBotId, loopDir } from "../domain/loops/model.ts";
import { resolveLoopPrompt } from "../infra/loops/prompt.ts";
import { LOOP_ROUNDS_PER_HOUR, loopLateMs, roundSkipReason, roundsInLastHour } from "../domain/loops/schedule.ts";
import { appendRound, loopHistoryFile } from "../infra/loops/history.ts";
import { roundKeyFor, roundTitle, truncateOutput } from "../domain/loops/round.ts";
import { conversationById, parseRoundKey, roundById } from "../infra/state/queries.ts";
import { ensureLoop, rememberRound, saveLoop, touchLoop, purgeLoop } from "../infra/state/write.ts";
import { isoAt, localStamp } from "../domain/shared/time.ts";
import { SYSTEM_GROUP } from "./consts.ts";

const RUNAWAY_PER_HOUR = 12;
const SEEN_RETENTION_MS = 72 * 3_600_000;
const MAX_SEEN = 5000;
const PROMPT_MAX_BYTES = 8 * 1024;
const DEFAULT_GRACE_MS = 6 * 3_600_000;

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function createSchedule(rt: any) {
  const { db, adapter, notices, log, appendLog, isoNow, now, config, running, sessionBound, botIdOfJob, loopHistoryDir, jobs, convs, loops, seen, meta, noticeRepo } = rt;

  function migrateScheduledPrompts() {
    let moved = 0;
    for (const job of jobs.list()) {
      if (job.status !== "scheduled") continue;
      const inbound = job.inbound ?? {};
      if (inbound.promptFile) continue;
      const raw = String(inbound.name ?? inbound.dedupeId ?? "");
      if (!raw) continue;
      let name = raw.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+/, "");
      if (!name) continue;
      if (name.length > 64) name = name.slice(0, 64);
      if (!NAME_PATTERN.test(name)) continue;
      if (name !== raw && (seen.has(name) || existsSync(promptPathFor(name)))) {
        const base = name.slice(0, 60);
        let seq = 2;
        while (seen.has(`${base}-${seq}`) || existsSync(promptPathFor(`${base}-${seq}`))) seq += 1;
        name = `${base}-${seq}`;
      }
      try {
        if (!existsSync(promptPathFor(name))) writePromptFile(name, String(inbound.text ?? ""));
        inbound.name = name;
        inbound.promptFile = promptPathFor(name);
        jobs.save(job);
        moved += 1;
      } catch (error: any) {
        log("warn", "prompt-migrate", job.id, String(error?.message ?? error));
      }
    }
    if (moved) log("info", "prompt-migrate", `${moved} scheduled jobs`);
  }

  function pruneSeen() {
    seen.prune();
  }

  function isScheduled(job: any) {
    return kindOf(job) === "scheduled";
  }

  function scheduledBrief(job: any) {
    const file = String(job.inbound?.promptFile ?? "").trim();
    if (file) {
      try {
        const text = readFileSync(file, "utf8").trim();
        if (text) return text;
      } catch (error: any) {}
    }
    return String(job.inbound?.text ?? "").trim();
  }

  function scheduledFields(job: any) {
    return {
      task_kind: kindOf(job),
      schedule_name: String(job.inbound?.name ?? "").trim(),
      schedule_at: String(job.dueAt ?? "").trim(),
      schedule_late_seconds: Number(job.lateMs) > 0 ? String(Math.round(Number(job.lateMs) / 1000)) : "",
    };
  }

  function isScheduledLike(job: any) {
    return isScheduled(job) || kindOf(job) === "wake";
  }

  function promptPathFor(name: any) {
    return join(config.userPromptsDir, "jobs", name, "prompt.md");
  }

  function writePromptFile(name: any, prompt: any) {
    const file = promptPathFor(name);
    const dir = join(config.userPromptsDir, "jobs", name);
    const temp = join(dir, `.prompt.md.${process.pid}.tmp`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(temp, prompt, { mode: 0o600 });
    renameSync(temp, file);
    return file;
  }

  function recentlyScheduled(key: any) {
    const since = now() - 3_600_000;
    return jobs.list().filter((job: any) => job.key === key && kindOf(job) !== "conversation" && Date.parse(job.createdAt ?? "") > since).length;
  }

  function callerChain() {
    const inside = process.env.AGENT_RELAY_SELF_CHAIN;
    return { inside: inside !== undefined, depth: Number(inside ?? 0) + 1 };
  }

  // A scheduled job carries a round key. At fire time that key says where the round
  // belongs: the same conversation when it is that conversation's own session, otherwise
  // the thread whose last message the round posted (a loop round posts a notice).
  function scheduledTarget(job: any) {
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
      ?? (noticeId ? noticeRepo.get(noticeId)?.messageId : null)
      ?? job.inbound?.replyTo
      ?? adapter.resolveThread(job.key)
      ?? null;
    if (!thread) return { error: "E4002" };
    const key = adapter.sessionFor(thread, botId);
    return { key, session: adapter.sessionFor(key, botId), channel: entry?.channel ?? null, thread };
  }

  async function failScheduledRound(job: any, code: any) {
    job.status = "failed";
    job.code = code;
    job.error = code;
    job.updatedAt = isoNow();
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
    } catch (error: any) {
      log("warn", "scheduled-failed-notice", String(error?.message ?? error));
    }
    return "failed";
  }

  // Where a due job goes once it is due: resolve the target, merge a --join wake into a
  // running turn when it can, or queue it behind whatever is running on its key.
  async function fireDueJob(job: any) {
    // A --join wake goes into the turn that is already running on the key it was
    // scheduled from; only a wake that finds nothing running resolves its target.
    if (job.kind === "wake") {
      const steered = await rt.steerIntoRunning({ ...job.inbound, key: job.key, kind: "wake" }, "wake");
      if (steered) {
        job.status = "done";
        job.answer = null;
        job.mergedInto = steered.job;
        job.updatedAt = isoNow();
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
    if (rt.keyIsBusy(job.key, job)) {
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
    appendLog({ event: "job-due", job: job.id, key: job.key, lateMs: job.lateMs, chain: job.chain });
    return "queued";
  }

  async function scheduleJob({ key, name, prompt, dueAt, join = false, graceMs = DEFAULT_GRACE_MS, targetRoundId = null, conversationId = null }: any = {}) {
    if (!NAME_PATTERN.test(String(name ?? ""))) return { rejected: "name-invalid" };
    let key2 = key;
    if (conversationId != null) {
      if (!db) return { rejected: "no-state-db" };
      const conv = conversationById(db, conversationId);
      const thread = conv ? db.query("SELECT t.thread_ts FROM threads t WHERE t.id = ?").get(conv.thread_id) : null;
      if (!conv || !thread) return { rejected: "unknown-conversation" };
      key2 = `slack-${String(thread.thread_ts).replaceAll(".", "")}-${conv.bot_id}`;
    } else if (targetRoundId != null) {
      if (!db) return { rejected: "no-state-db" };
      const round = roundById(db, targetRoundId);
      if (!round) return { rejected: "unknown-round" };
      key2 = `${round.loop_id}-r${round.round}`;
    } else if (!convs.get(key)) return { rejected: "unknown-key" };
    key = key2;
    const body = String(prompt ?? "").trim();
    if (!body) return { rejected: "empty-prompt" };
    if (Buffer.byteLength(body) > PROMPT_MAX_BYTES) return { rejected: "too-long" };
    if (seen.has(name) || existsSync(promptPathFor(name))) return { rejected: "name-taken" };
    if (recentlyScheduled(key) >= RUNAWAY_PER_HOUR) return { rejected: "runaway" };
    const parsed = Date.parse(dueAt ?? "");
    const at = Number.isFinite(parsed) ? parsed : now();
    const context = adapter.selfContext(key);
    let promptFile;
    try {
      promptFile = writePromptFile(String(name), body);
    } catch (error: any) {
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
      rootText: convs.get(key)?.rootText ?? body,
      authorId: "self",
      messageId: null,
      ...context,
    };

    const caller = callerChain();
    // A --join wake that fires now goes straight into the turn already running on this
    // key; nothing is created when it lands.
    if (at <= now() && join) {
      const steered = await rt.steerIntoRunning({ ...inbound, key, kind: "wake" }, "wake");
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
    }) as any;
    const job = jobs.add(created);
    const entry = convs.get(key);
    if (entry && !entry.rootText) entry.rootText = job.inbound.rootText;
    pruneSeen();
    appendLog({ event: "job-scheduled", job: job.id, key, due: job.dueAt, chain: job.chain });
    if (at <= now()) {
      await fireDueJob(job);
      rt.drainInbox();
    }
    return { job: job.id };
  }

  function findJobByName(name: any) {
    const id = seen.get(name);
    if (id) {
      const job = jobs.get(id);
      if (job) return job;
    }
    return jobs.findByName(name);
  }

  function cancelScheduled({ name }: any = {}) {
    const job = findJobByName(String(name ?? ""));
    if (!job) return { rejected: "unknown" };
    if (job.status !== "scheduled") return { rejected: "already-started", job: job.id };
    job.status = "cancelled";
    job.error = "cancelled";
    job.updatedAt = isoNow();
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
        appendLog({ event: "job-expired", job: job.id, key: job.key, due: job.dueAt });
        touched += 1;
        continue;
      }
      const outcome = await fireDueJob(job);
      if (outcome !== "waiting") touched += 1;
    }
    rt.drainInbox();
    return touched;
  }

  function loopLastLine(loop: any) {
    const at = Date.parse(loop.lastRunAt ?? "");
    if (!Number.isFinite(at)) return "This is the first round.";
    return `${localStamp(at)} ${loop.lastOutcome ?? "-"} (${loop.lastRunId ?? "-"})`;
  }

  function loopOfRound(job: any) {
    if (job?.loop?.id) return job.loop;
    const parsed = parseRoundKey(job?.key);
    const loop = parsed ? loops.get(parsed.loopId) : null;
    if (!parsed || !loop) return null;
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

  function roundTargetOf(job: any) {
    if (kindOf(job) === "loop") return job.loop ?? loopOfRound(job);
    if (job.targetRoundId != null) return loopOfRound(job);
    return null;
  }

  function openRoundJob(loop: any) {
    if (!loop?.lastRunId) return null;
    const job = jobs.findByDedupe(loop.lastRunId);
    return job && !isFinished(job) ? job : null;
  }

  function roundJobIdsOf(loopId: any) {
    const pattern = new RegExp(`^${String(loopId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-r\\d+$`);
    return jobs.list().filter((job: any) => pattern.test(String(job.key ?? ""))).map((job: any) => job.id);
  }

  function loopBusy(loopId: any) {
    return jobs.list().filter((job: any) => String(job.key ?? "").startsWith(`${loopId}-r`) && /^\d+$/.test(String(job.key ?? "").slice(String(loopId).length + 2))).some((job: any) => !isFinished(job));
  }

  function purgeLoopEverywhere(loopId: any) {
    const jobIds = roundJobIdsOf(loopId);
    loops.purge(loopId, jobIds);
    for (const id of jobIds) jobs.delete(id);
    try {
      unlinkSync(loopHistoryFile(loopHistoryDir, loopId));
    } catch (error: any) {}
    appendLog({ event: "loop-deleted", loop: loopId, jobs: jobIds.length });
  }

  async function runLoopRound(loop: any, { trigger = "tick" }: any = {}) {
    const at = now();
    const round = Number(loop.lastRound ?? 0) + 1;
    const runId = roundKeyFor(loop.id, round);
    const header = roundTitle(loop, round);
    const lateMs = loopLateMs(loop, at);
    const promptFile = canonicalPromptPath(config.configDir, loop.id);
    const source = resolveLoopPrompt(promptFile);
    const ownerBot = loopBotId(loop);
    ensureLoop(db, loop, at);
    const job = rt.acceptJob({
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
    }, {}, { kind: "loop", chain: 0, dueAt: isoAt(at - lateMs), lateMs });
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
    rememberRound(db, { loopId: loop.id, round, jobId: job.id, startedAt: at });
    touchLoop(db, { loopId: loop.id, round, runId, at });
    meta.addRoundStamp(at);
    loop.lastRound = round;
    loop.lastRunId = runId;
    loop.lastRunAt = isoAt(at);
    loop.lastOutcome = null;
    appendLog({ event: "loop-round", loop: loop.id, runId, job: job.id, trigger, lateMs });
    if (source.error) {
      job.status = "failed";
      job.error = source.error;
      job.loopRoundStatus = "failed";
      job.updatedAt = isoNow();
      appendLog({ event: "prompt-source", loop: loop.id, runId, error: source.error, path: promptFile });
      await finishRound(job);
      return job;
    }
    rt.drainInbox();
    return job;
  }

  function throttleNotice(loopId: any = "") {
    const at = Date.parse(meta.get("loop_throttle_at") ?? "");
    if (Number.isFinite(at) && now() - at < 3_600_000) return;
    const noticedAt = now();
    meta.set("loop_throttle_at", isoAt(noticedAt));
    notices
      .emit({ head: messageText("N2002", noticedAt), text: String(loopId ?? ""), group: SYSTEM_GROUP, at: noticedAt })
      .catch((error: any) => log("warn", "loop-throttle-notice", String(error?.message ?? error)));
  }

  async function startDueLoops() {
    const at = now();
    let started = 0;
    for (const loop of loops.list()) {
      const reason = roundSkipReason({
        loop,
        nowMs: at,
        openJob: openRoundJob(loop),
        running: running.size,
        maxWorkers: adapter.maxWorkers,
        roundsLastHour: roundsInLastHour(meta.roundStamps(), at) + started,
        hourLimit: LOOP_ROUNDS_PER_HOUR,
      });
      if (reason === "throttled") {
        throttleNotice(loop.id);
        continue;
      }
      if (reason === "busy") {
        loop.lastSkipAt = isoAt(at);
        appendLog({ event: "loop-skip", loop: loop.id, at: isoAt(at) });
        continue;
      }
      if (reason) continue;
      await runLoopRound(loop, { trigger: "tick" });
      started += 1;
    }
    return started;
  }

  async function finishRound(job: any) {
    const loop = loops.get(job.loop?.id);
    const runId = roundKeyFor(job.loop.id, job.loop.round);
    const messageId = convs.get(job.key)?.messageId ?? job.parts?.[0]?.messageId ?? null;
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
            .catch((error: any) => log("warn", "loop-pause-notice", String(error?.message ?? error)));
        }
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
      bot: job.loop.botId ?? null,
      messageId,
      outcome,
      error: job.error ?? null,
      lateMs: job.loop.lateMs ?? 0,
      output: truncateOutput(job.loopOutput ?? ""),
    });
  }

  return {
    migrateScheduledPrompts, pruneSeen, isScheduled, scheduledBrief, scheduledFields, isScheduledLike,
    promptPathFor, writePromptFile, recentlyScheduled, callerChain, scheduledTarget, failScheduledRound,
    fireDueJob, scheduleJob, findJobByName, cancelScheduled, startDueJobs, loopLastLine, loopOfRound,
    roundTargetOf, openRoundJob, roundJobIdsOf, loopBusy, purgeLoopEverywhere, runLoopRound,
    throttleNotice, startDueLoops, finishRound, NAME_PATTERN,
  };
}