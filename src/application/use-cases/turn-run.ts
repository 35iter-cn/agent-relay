import type { ApplicationServices } from "../contracts/services.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { INTERACTION_REQUEST } from "../contracts/workers.ts";
import { createJob, isConversationCategory, isFinished, kindOf } from "../../domain/jobs/model.ts";
import { messageText, replyText } from "../../domain/replies.ts";
import { CONVERSATION_RELOAD_IDLE_MS, NARRATION_MIN_CHARS } from "../../application/shared/limits.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { ASK_DECLINE_LIMIT, SYSTEM_GROUP } from "../shared/consts.ts";
import { isBusyError, isEmptyTurn, mayRetryEmpty } from "./turn-rules.ts";

const DEFER_RETRY_MS = 30_000;
const NO_QUOTA_STOP = "rate_limit";

export interface TurnWorkerDeps {
  acquireWorker: any;
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  armStallTimer: any;
  backlogLimit: any;
  botIdOfJob: any;
  children: any;
  clearProgress: any;
  clearSyntheticBuffer: any;
  clearTurnWaiting: any;
  config: RelayConfig;
  convs: any;
  db: any;
  deliver: any;
  deliverRound: any;
  deliverRoundMessage: any;
  deps: Record<string, any>;
  disarmStallTimer: any;
  drainInbox: any;
  dropReceipts: any;
  finishRound: any;
  identifierLine: any;
  idleTimers: any;
  instanceId: any;
  isAnswerSegment: any;
  isScheduledLike: any;
  isoNow: () => string;
  jobs: any;
  lastDeliveredText: any;
  log: Log;
  loopOfRound: any;
  mapDelete: any;
  mapGet: any;
  mapHas: any;
  mapSet: any;
  markTurnStarted: any;
  markTurnWaiting: any;
  notes: any;
  notices: any;
  now: () => number;
  poolByKey: any;
  poolOpts: Record<string, unknown>;
  pools: any;
  probe: any;
  progressPromises: any;
  prompts: any;
  pruneSeen: any;
  readStartTicks: any;
  rememberDeliveryCtx: any;
  roundStartedAt: any;
  roundTargetOf: any;
  running: any;
  runtimeInbounds: any;
  scheduleIdleClose: any;
  scheduledBrief: any;
  scheduledFields: any;
  seen: any;
  sendAnswerSegment: any;
  services: ApplicationServices;
  sessionBound: any;
  sessionDelivery: any;
  sessionJobHandlers: any;
  settleRoundDelivery: any;
  slotFor: any;
  startProgress: any;
  syntheticBuffers: any;
  syntheticSettleMs: any;
  timings: Record<string, number>;
  workerIdleMs: any;
  workers: any;
}

export function createTurnWorker(input: TurnWorkerDeps) {
  const { acquireWorker, armStallTimer, clearProgress, clearSyntheticBuffer, clearTurnWaiting, deliver, deliverRound, deliverRoundMessage, disarmStallTimer, finishRound, identifierLine, isAnswerSegment, isScheduledLike, loopOfRound, markTurnStarted, markTurnWaiting, pruneSeen, rememberDeliveryCtx, roundStartedAt, roundTargetOf, scheduleIdleClose, scheduledBrief, scheduledFields, sendAnswerSegment, settleRoundDelivery, startProgress } = input;
  const {
    services, adapter, config, deps, now, instanceId, log, timings, db,
    notices, prompts, children, workers, pools, poolByKey, idleTimers, notes, runtimeInbounds, running,
    sessionJobHandlers, progressPromises, sessionDelivery, syntheticBuffers, lastDeliveredText,
    mapGet, mapHas, mapSet, mapDelete, slotFor, workerIdleMs, syntheticSettleMs, isoNow, appendLog,
    botIdOfJob, sessionBound, readStartTicks, backlogLimit, poolOpts, jobs, convs, seen,
    dropReceipts, drainInbox, probe,
  } = input;

  function takeNote(job: any): string | undefined {
    const note = notes.get(job.id);
    notes.delete(job.id);
    return note;
  }

  function runtimeInbound(job: any): any {
    let inbound = runtimeInbounds.get(job.id);
    if (!inbound) {
      inbound = { ...job.inbound, key: job.key, session: job.session, noticeId: job.noticeId ?? null };
      runtimeInbounds.set(job.id, inbound);
    }
    return inbound;
  }

  /**
   * Is the idle mark due? Without a harness handle there is no context to drop, so it does not count.
   * The clock takes the moment the last round ended, not the thread's last message — the user just speaking does not mean the session is still hot.
   */
  function idleReloadDue(conversationId: any, job: any, entry: any): boolean {
    if (!sessionBound(entry)) return false;
    const endedAt = services.lastTurnEndedAt(db, conversationId, { excludeJobId: Number(String(job.id ?? "").replace(/^job-/, "")) });
    if (endedAt == null) return false;
    return now() - endedAt > CONVERSATION_RELOAD_IDLE_MS;
  }

  /** When due, first swap the session that should be swapped, then enter this round; when not due, just run. */
  function prepareTurn(job: any, entry: any): any {
    if (!db) return null;
    // schedule / wake are rounds that "continue the previous session": they do not carry a cold start, and should not
    // lose memory because of one reload (after #135 scheduled has no cold prompt). The mark stays on the session, landing on the next ordinary message.
    if (isScheduledLike(job) || kindOf(job) === "loop") return null;
    const conversationId = services.conversationIdForKey(db, job.key);
    if (conversationId == null) return null;
    // the set ones (identity swap / `conversation reload`) go first: that is a cold start the person explicitly asked for.
    if (services.conversationNeedsReset(db, conversationId)) return resetConversationSession(job, entry, "reset");
    if (!idleReloadDue(conversationId, job, entry)) return null;
    return resetConversationSession(job, entry, "idle");
  }

  /**
   * Make the next round really swap the harness session: clear both handles (the one in the db and the in-memory projection), and close
   * the still-live worker — otherwise acquireWorker would reuse it directly and the old context would stay inside.
   * Four things set this: swapping the identity, editing the identity's body, `conversation reload`, idle too long; they all come here the same way.
   * The close happens at the round's start, without interrupting the round that is answering. The session's identity (`soul_id`) does not move.
   */
  async function resetConversationSession(job: any, entry: any, reason: string = "reset"): Promise<boolean> {
    const conversationId = db ? services.conversationIdForKey(db, job.key) : null;
    if (conversationId == null) return false;
    // the dropped handle must be taken before it is cleared: the reloaded round's first prompt must say who it was.
    const dropped = entry?.harnessSessionId ?? entry?.harnessSessionFile ?? null;
    const worker = mapGet(workers, job.key, job);
    if (worker && !worker.exited()) {
      try {
        await worker.close();
      } catch (error: any) {
        log("warn", "session-reset-close", String(error instanceof Error ? error.message : error));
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
    services.setAgentSession(db, conversationId, null);
    services.clearResetPending(db, conversationId);
    appendLog({ event: "session-reset", key: job.key, conversation: conversationId, reason, session: dropped });
    return true;
  }

  /** The cold-start note belongs only to that round's first prompt: taking it consumes it, a retry will not get it again. */
  function takeReload(entry: any): { reason: string; previous: any } | null {
    const reason = String(entry?.resetReason ?? "");
    if (!reason) return null;
    const reload = { reason, previous: entry.resetSession ?? null };
    delete entry.resetReason;
    delete entry.resetSession;
    return reload;
  }

  function buildPrompt(job: any, entry: any, full: boolean): any {
    const inbound = runtimeInbound(job);
    const conversationId = db ? services.conversationIdForKey(db, job.key) : null;
    const extra = { conversation_id: conversationId == null ? "" : String(conversationId) };
    // the identity enters the prompt only on the session's first round: binding already forced a session swap, and later rounds still have it in context.
    const soul = full && db && conversationId != null ? services.soulForConversation(db, conversationId) : null;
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

  function execute(job: any, entry: any): any {
    const ready = prepareTurn(job, entry);
    if (ready && typeof ready.then === "function") return ready.then(() => runTurn(job, entry));
    return runTurn(job, entry);
  }

  function runTurn(job: any, entry: any): any {
    if (!job.loop && job.targetRoundId != null) {
      const loop = loopOfRound(job);
      if (loop) job.loop = { ...loop, resume: true };
    }
    const inbound = runtimeInbound(job);
    const full = !sessionBound(entry);
    if (isScheduledLike(job) || kindOf(job) === "loop") {
      const built = buildPrompt(job, entry, full);
      const render = (prompt: string) => {
        if (kindOf(job) === "loop" && !String(prompt ?? "").trim()) {
          appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
          job.status = "failed";
          job.error = "empty-prompt";
          job.loopRoundStatus = "failed";
          job.updatedAt = isoNow();
          return finishRound(job);
        }
        return spawnWorker(job, entry, inbound, prompt, false);
      };
      return typeof built?.then === "function" ? built.then(render) : render(built);
    }
    if (!full) return spawnWorker(job, entry, inbound, prompts.turnMessage({ adapter, inbound }), false);
    const built = buildPrompt(job, entry, full);
    const run = (prompt: string) => {
      if (String(prompt ?? "").trim()) return spawnWorker(job, entry, inbound, prompt, true);
      appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
      job.error = "empty-prompt";
      return applyWorkerResult(job, entry, inbound, { code: "E1001", raw: "empty-prompt", status: "failed", started: now(), mode: "print" });
    };
    if (typeof built?.then === "function") return built.then(run);
    return run(built);
  }

  function spawnWorker(job: any, entry: any, inbound: any, prompt: string, full: boolean): any {
    appendLog({ event: "dispatch", job: job.id, key: inbound.key, session: entry.session, full, mode: "rpc" });
    return runRpcJob(job, entry, inbound, prompt, full);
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
  async function noteInteractionRequest(job: any, key: any, record: any): Promise<number> {
    const worker = mapGet(children, key);
    const n = Number(job.askDeclines ?? 0) + 1;
    job.askDeclines = n;
    job.askDeclinedAt = isoNow();
    job.updatedAt = job.askDeclinedAt;
    let steered = null;
    if (n >= ASK_DECLINE_LIMIT) {
      notes.set(job.id, "E3002");
      appendLog({ event: "ask-limit", job: job.id, key, n });
      try {
        await worker?.abort?.();
      } catch (error: any) {
        log("warn", "ask-abort", String(error instanceof Error ? error.message : error));
      }
    } else if (worker?.steerMode === "native") {
      try {
        steered = (await worker.steer({ text: prompts.message("ask-unavailable.md") })) ?? null;
      } catch (error: any) {
        log("warn", "ask-steer", String(error instanceof Error ? error.message : error));
      }
    } else {
      // No native steer: the note cannot land in this turn (ACP refuses a second prompt on a
      // live turn). Cancel the turn; runRpcJob sends the note as the round's next prompt.
      // `chat_about_this` told the model someone is there to discuss; the note says nobody saw it.
      job.askRestart = true;
      try {
        await worker?.abort?.();
      } catch (error: any) {
        log("warn", "ask-abort", String(error instanceof Error ? error.message : error));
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

  async function applyWorkerResult(
    job: any,
    entry: any,
    inbound: any,
    { code = null, raw = null, text = null, status, started, mode = "print", exit = 0, killed = false, delivered = false, handled = false }: { code?: string | null; raw?: string | null; text?: string | null; status: string; started: number; mode?: string; exit?: number; killed?: boolean; delivered?: boolean; handled?: boolean },
  ): Promise<void> {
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
      try {
        const at = now();
        await notices.emit({
          head: messageText(code, at),
          text: identifierLine(job),
          group: SYSTEM_GROUP,
          botId: botIdOfJob(job),
          at,
        });
      } catch (error: any) {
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
    if (roundTargetOf(job)) await settleRoundDelivery(job, delivered);
    else if (isConversationCategory(job)) await deliver(job);
    else await deliverRound(job);
    await dropReceipts(job);
    if (kindOf(job) === "loop") await finishRound(job);
    runtimeInbounds.delete(job.id);
  }

  function runRpcJob(job: any, entry: any, inbound: any, prompt: string, full: boolean): Promise<void> {
    const key = inbound.key;
    const started = now();
    return (async () => {
      let worker;
      try {
        worker = await acquireWorker(key, entry.session, job.chain, inbound, job);
      } catch (error: any) {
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
      const run: { text: string; stopReason: string | null; segments: any[]; undelivered: any[]; sending: Promise<void>; index: number } = { text: "", stopReason: null, segments: [], undelivered: [], sending: Promise.resolve(), index: 0 };
      const roundState = { loop: roundTargetOf(job), posted: false, sent: false, messageId: null as string | null, channel: null as string | null };
      if (roundState.loop) {
        const recorded = convs.get(key);
        roundState.posted = Boolean(recorded?.messageId);
        roundState.messageId = recorded?.messageId ? String(recorded.messageId) : null;
        roundState.channel = recorded?.channel ? String(recorded.channel) : null;
      }
      const deliverSegments = isConversationCategory(job) && !roundState.loop;
      let settle: ((value: any) => void) | undefined;
      let settled = new Promise<any>((resolve) => (settle = resolve));
      clearSyntheticBuffer(key);
      rememberDeliveryCtx(key, inbound);
      const onJobEvent = (record: any) => {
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
          settle!({ aborted: Boolean(record.aborted) || job.status === "interrupted", stopReason: record.stopReason ?? null });
          return;
        }
        if (record.type === "turn_waiting") {
          markTurnWaiting(job);
          return;
        }
        if (record.type === "turn_start") {
          void markTurnStarted(job).catch((error: any) => log("warn", "turn-start", String(error?.message ?? error)));
          return;
        }
        if (record.type === INTERACTION_REQUEST) {
          void noteInteractionRequest(job, key, record).catch((error: any) => log("warn", "ask-declined", String(error?.message ?? error)));
          return;
        }
        if (record.type === "tool_execution_start") {
          if (job.waitingFirstFrame) void markTurnStarted(job).catch((error: any) => log("warn", "turn-start", String(error?.message ?? error)));
          job.activity = { at: now(), open: { name: record.toolName ?? null, startedAt: now(), declaredMs: null, callIds: [record.toolCallId].filter(Boolean), head: services.headOfArgs(record.args), tools: [] } };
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
            void markTurnStarted(job).catch((error: any) => log("warn", "turn-start", String(error?.message ?? error)));
          } else {
            job.activity = { at: now(), open: job.activity?.open ?? null };
          }
          return;
        }
        if (record.type === "message_end" && record.message?.role === "assistant") {
          const content = Array.isArray(record.message.content) ? record.message.content : [];
          const reason = record.message.stopReason ?? null;
          const text = content.filter((part: any) => part && part.type === "text").map((part: any) => part.text).join("");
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
      const offExit = worker.onExit(({ code, signal }: { code: number | null; signal: string | null }) => settle!({ exit: true, code, signal }));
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
      armStallTimer(job, key);
      // One reaction per turn. Reply paths set it after the backlog guard; jobs created
      // outside those paths (loop, steer-resend, stall-restart, deferred retry, scheduled)
      // get it here. Do not set waitingFirstFrame here — only turn_waiting does.
      if (!progressPromises.has(job.id)) startProgress(job);

      let disposition = "started";
      try {
        disposition = await worker.prompt(services.expandAttachments({ prompt, attachments: inbound.attachments, includeText: false }));
      } catch (error: any) {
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
        run.text = "";
        run.stopReason = null;
        run.segments = [];
        run.index = 0;
        run.undelivered = [];
        settled = new Promise<any>((resolve) => (settle = resolve));
        try {
          await worker.prompt({ text: prompts.message("ask-unavailable.md") });
          outcome = await settled;
          await run.sending;
        } catch (error: any) {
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
        const skip = (reason: string, extra: any = {}) =>
          appendLog({ event: "empty-retry-skipped", job: job.id, key, reason, ...extra });
        let retry = false;
        if (convs.get(key)?.activeJob !== job.id) {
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
          } catch (error: any) {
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

  // A harness that says "still processing" never costs the message: the job goes back
  // to queued, retries after a backoff, and produces no conversation text at all.
  function deferJob(job: any) {
    job.status = "queued";
    delete job.waitFor;
    job.attempts = Number(job.attempts ?? 0) + 1;
    job.retryAt = isoAt(now() + DEFER_RETRY_MS);
    job.lease = null;
    job.updatedAt = isoNow();
    const entry = convs.get(job.key);
    if (entry?.activeJob === job.id) entry.activeJob = null;
    appendLog({ event: "deferred", job: job.id, key: job.key, attempts: job.attempts, retryAt: job.retryAt });
    setTimeout(drainInbox, DEFER_RETRY_MS).unref?.();
    return job;
  }

  async function drainUnconsumedSteers(job: any, worker: any) {
    // The rows are the record: a restart rebuilds memory from them, so "was this
    // interjection taken?" is asked of the database, not of a list this process happens to hold.
    const pending = services.pendingSteers(db, job.id);
    if (!pending.length) return;
    const markTaken = () => {
      services.consumeSteers(db, job.id, pending.map((steer: any) => steer.seq));
      for (const steer of job.steers ?? []) steer.consumed = true;
    };
    let snapshot = null;
    try {
      snapshot = await worker.state();
    } catch (error: any) {
      log("warn", "steer-state", String(error?.message ?? error));
    }
    if (!snapshot || !snapshot.pendingMessageCount) {
      markTaken();
      return;
    }
    try {
      await worker.command("clear_queue");
    } catch (error: any) {
      log("warn", "steer-clear", String(error?.message ?? error));
    }
    markTaken();
    await dropReceipts(job);
    const text = pending.map((steer: any) => steer.text).filter(Boolean).join("\n\n");
    const messageId = pending.map((steer: any) => steer.messageId).filter(Boolean).at(-1) ?? job.inbound?.messageId ?? null;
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
    const created = jobs.build(inbound, isoNow, { auto: "steer-resend" }) as any;
    const next = jobs.add(created);
    appendLog({ event: "steer-resend", job: next.id, from: job.id, key: job.key });
    drainInbox();
  }

  return {
    takeNote, runtimeInbound, idleReloadDue, prepareTurn, resetConversationSession,
    takeReload, buildPrompt, execute, runTurn, spawnWorker, noteInteractionRequest, applyWorkerResult,
    runRpcJob, isBusyError, isEmptyTurn, mayRetryEmpty, deferJob, drainUnconsumedSteers,
  };
}
