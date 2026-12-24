import { expandAttachments } from "../adapters/workers/index.ts";
import { INTERACTION_REQUEST } from "../adapters/workers/contract.ts";
import { createJob, isConversationCategory, isFinished, kindOf } from "../domain/jobs/model.ts";
import { headOfArgs } from "../domain/jobs/signals.ts";
import { messageText, replyText } from "../domain/replies.ts";
import { addressOfJob } from "../infra/state/address.ts";
import { addressBusy, conversationIdForKey, lastTurnEndedAt, parseRoundKey, pendingSteers, queuedJobs, roundFor } from "../infra/state/queries.ts";
import { consumeSteers, rememberConversation, saveJob, setAgentSession } from "../infra/state/write.ts";
import { clearResetPending, conversationNeedsReset, soulForConversation } from "../infra/state/souls.ts";
import { CONVERSATION_RELOAD_IDLE_MS, NARRATION_MIN_CHARS } from "../infra/shared/limits.ts";
import { isoAt } from "../infra/shared/time.ts";
import { ASK_DECLINE_LIMIT, SYSTEM_GROUP } from "./consts.ts";

const DEFER_RETRY_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;
/**
 * The one stop reason that is not "this answer got lost": the harness's account has
 * run out of quota, so no retry and no rephrase can produce a round. It gets its own
 * code and its own sentence, because the person has to go fix a bill, not resend.
 */
const NO_QUOTA_STOP = "rate_limit";

export function createTurn(rt: any) {
  const {
    adapter, config, deps, now, instanceId, spawn, log, timings, state, db, save, flush, persistJob,
    notices, prompts, children, workers, pools, poolByKey, idleTimers, notes, runtimeInbounds, running,
    sessionJobHandlers, progressPromises, sessionDelivery, syntheticBuffers, lastDeliveredText,
    mapGet, mapHas, mapSet, mapDelete, slotFor, workerIdleMs, syntheticSettleMs, isoNow, appendLog,
    botIdOfJob, sessionBound, readStartTicks, backlogLimit, poolOpts,
  } = rt;

  let backlogNotified = false;

  function takeNote(job: any): string | undefined {
    const note = notes.get(job.id);
    notes.delete(job.id);
    return note;
  }

  /**
   * A backlog is a circuit breaker, not a tuning knob: normal bursts never reach it.
   * The incident drops exactly one message and tells the system group once.
   */
  function guardBacklog(job: any): boolean {
    if (state.inbox.length < backlogLimit) {
      backlogNotified = false;
      return false;
    }
    appendLog({ event: "queue-backlog", job: job.id, key: job.key, backlog: state.inbox.length });
    if (!backlogNotified) {
      backlogNotified = true;
      const at = now();
      void notices.emit({ head: messageText("N4001", at), group: SYSTEM_GROUP, at }).catch((error: any) =>
        log("warn", "queue-backlog-notice", String(error instanceof Error ? error.message : error)),
      );
    }
    return true;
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
    const endedAt = lastTurnEndedAt(db, conversationId, { excludeJobId: Number(String(job.id ?? "").replace(/^job-/, "")) });
    if (endedAt == null) return false;
    return now() - endedAt > CONVERSATION_RELOAD_IDLE_MS;
  }

  /** When due, first swap the session that should be swapped, then enter this round; when not due, just run. */
  function prepareTurn(job: any, entry: any): any {
    if (!db) return null;
    // schedule / wake are rounds that "continue the previous session": they do not carry a cold start, and should not
    // lose memory because of one reload (after #135 scheduled has no cold prompt). The mark stays on the session, landing on the next ordinary message.
    if (rt.isScheduledLike(job) || kindOf(job) === "loop") return null;
    const conversationId = conversationIdForKey(db, job.key);
    if (conversationId == null) return null;
    // the set ones (identity swap / `conversation reload`) go first: that is a cold start the person explicitly asked for.
    if (conversationNeedsReset(db, conversationId)) return resetConversationSession(job, entry, "reset");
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
    const conversationId = db ? conversationIdForKey(db, job.key) : null;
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
    setAgentSession(db, conversationId, null);
    clearResetPending(db, conversationId);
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
    if (rt.isScheduledLike(job)) return prompts.scheduled({ ...base, ...rt.scheduledFields(job), brief: rt.scheduledBrief(job), full });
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
      const loop = rt.loopOfRound(job);
      if (loop) job.loop = { ...loop, resume: true };
    }
    const inbound = runtimeInbound(job);
    const full = !sessionBound(entry);
    if (rt.isScheduledLike(job) || kindOf(job) === "loop") {
      const built = buildPrompt(job, entry, full);
      const render = (prompt: string) => {
        if (kindOf(job) === "loop" && !String(prompt ?? "").trim()) {
          appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
          job.status = "failed";
          job.error = "empty-prompt";
          job.loopRoundStatus = "failed";
          job.updatedAt = isoNow();
          persistJob(job);
          save();
          return rt.finishRound(job);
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
      save();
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
    save();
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
      save();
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
    rt.disarmStallTimer(inbound.key);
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
      await rt.clearProgress(job);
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
      await rt.clearProgress(job);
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
          text: rt.identifierLine(job),
          group: SYSTEM_GROUP,
          botId: botIdOfJob(job),
          at,
        });
      } catch (error: any) {
        log("warn", "round-terminated-notice", String(error?.message ?? error));
      }
      runtimeInbounds.delete(job.id);
      await rt.finishRound(job);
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
    if (rt.roundTargetOf(job)) await rt.settleRoundDelivery(job, delivered);
    else if (isConversationCategory(job)) await rt.deliver(job);
    else await rt.deliverRound(job);
    await dropReceipts(job);
    if (kindOf(job) === "loop") await rt.finishRound(job);
    runtimeInbounds.delete(job.id);
  }

  function runRpcJob(job: any, entry: any, inbound: any, prompt: string, full: boolean): Promise<void> {
    const key = inbound.key;
    const started = now();
    return (async () => {
      let worker;
      try {
        worker = await rt.acquireWorker(key, entry.session, job.chain, inbound, job);
      } catch (error: any) {
        log("error", "rpc-handshake", String(error?.message ?? error));
        rt.scheduleIdleClose(key);
        return applyWorkerResult(job, entry, inbound, {
          code: "E2001",
          raw: String(error?.message ?? error),
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      const run: { text: string; stopReason: string | null; segments: any[]; undelivered: any[]; sending: Promise<void>; index: number } = { text: "", stopReason: null, segments: [], undelivered: [], sending: Promise.resolve(), index: 0 };
      const roundState = { loop: rt.roundTargetOf(job), posted: false, sent: false, messageId: null as string | null, channel: null as string | null };
      if (roundState.loop) {
        const recorded = state.convs[key];
        roundState.posted = Boolean(recorded?.messageId);
        roundState.messageId = recorded?.messageId ? String(recorded.messageId) : null;
        roundState.channel = recorded?.channel ? String(recorded.channel) : null;
      }
      const deliverSegments = isConversationCategory(job) && !roundState.loop;
      let settle: ((value: any) => void) | undefined;
      let settled = new Promise<any>((resolve) => (settle = resolve));
      rt.clearSyntheticBuffer(key);
      rt.rememberDeliveryCtx(key, inbound);
      const onJobEvent = (record: any) => {
        if (record.type === "agent_settled") {
          rt.clearTurnWaiting(job);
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
          rt.markTurnWaiting(job);
          return;
        }
        if (record.type === "turn_start") {
          void rt.markTurnStarted(job).catch((error: any) => log("warn", "turn-start", String(error?.message ?? error)));
          return;
        }
        if (record.type === INTERACTION_REQUEST) {
          void noteInteractionRequest(job, key, record).catch((error: any) => log("warn", "ask-declined", String(error?.message ?? error)));
          return;
        }
        if (record.type === "tool_execution_start") {
          if (job.waitingFirstFrame) void rt.markTurnStarted(job).catch((error: any) => log("warn", "turn-start", String(error?.message ?? error)));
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
            void rt.markTurnStarted(job).catch((error: any) => log("warn", "turn-start", String(error?.message ?? error)));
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
            run.sending = run.sending.then(() => rt.sendAnswerSegment(job, segment, run));
            return;
          }
          if (!rt.isAnswerSegment(reason, text)) {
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
            run.sending = run.sending.then(() => rt.sendAnswerSegment(job, segment, run));
            return;
          }
          if (roundState.loop) {
            run.sending = run.sending.then(() => rt.deliverRoundMessage(job, segment, run, roundState));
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
      save();
      rt.armStallTimer(job, key);
      // One reaction per turn. Reply paths set it after the backlog guard; jobs created
      // outside those paths (loop, steer-resend, stall-restart, deferred retry, scheduled)
      // get it here. Do not set waitingFirstFrame here — only turn_waiting does.
      if (!progressPromises.has(job.id)) rt.startProgress(job);

      let disposition = "started";
      try {
        disposition = await worker.prompt(expandAttachments({ prompt, attachments: inbound.attachments, includeText: false }));
      } catch (error: any) {
        if (isBusyError(error)) return deferJob(job);
        sessionJobHandlers.delete(key);
        offExit();
        rt.scheduleIdleClose(key);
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
          } catch (error: any) {
            log("warn", "empty-retry", String(error?.message ?? error));
          }
        }
      }
      // Drop the job handler but keep the durable session delivery listener for auto-wake.
      sessionJobHandlers.delete(key);
      offExit();
      rt.scheduleIdleClose(key);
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

  function isBusyError(error: any) {
    return /already processing|rpc-timeout prompt/i.test(String(error?.message ?? error));
  }

  /**
   * A round that ended with nothing on the wire: no segments, no text, and no stop of its own.
   * A dead harness is excluded — its session is gone, so "say that again" has nobody to reach.
   */
  function isEmptyTurn(run: any, outcome: any, worker: any) {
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
  function mayRetryEmpty(job: any) {
    return isConversationCategory(job) && !job.emptyRetryAt;
  }

  // A harness that says "still processing" never costs the message: the job goes back
  // to queued, retries after a backoff, and produces no conversation text at all.
  function deferJob(job: any) {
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

  async function drainUnconsumedSteers(job: any, worker: any) {
    // The rows are the record: a restart rebuilds memory from them, so "was this
    // interjection taken?" is asked of the database, not of a list this process happens to hold.
    const pending = db ? pendingSteers(db, job.id) : (job.steers ?? []).filter((steer: any) => !steer.consumed);
    if (!pending.length) return;
    const markTaken = () => {
      if (db) consumeSteers(db, job.id, pending.map((steer: any) => steer.seq));
      for (const steer of job.steers ?? []) steer.consumed = true;
      save();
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
    const next = createJob(state, inbound, isoNow) as any;
    next.auto = "steer-resend";
    state.jobs[next.id] = next;
    state.inbox.push(next.id);
    state.seen[inbound.dedupeId] = next.id;
    save();
    appendLog({ event: "steer-resend", job: next.id, from: job.id, key: job.key });
    drainInbox();
  }

  function startJob(job: any) {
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
      .catch((error: any) => {
        log("error", "execute", String(error?.message ?? error));
        job.status = "failed";
        job.error = String(error?.message ?? error);
        persistJob(job);
      })
      .finally(async () => {
        running.delete(job.id);
        job.elapsedMs = now() - rt.roundStartedAt(job);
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

  async function probe(key: string) {
    const worker = mapGet(workers, key);
    if (!worker || worker.exited()) return { kind: "absent", pending: 0 };
    let snapshot = null;
    try {
      snapshot = await worker.state({ timeoutMs: PROBE_TIMEOUT_MS });
    } catch {
      snapshot = null;
    }
    if (!snapshot) return { kind: "stale", pending: 0 };
    if (snapshot.isStreaming) return { kind: "busy", pending: 0 };
    return { kind: "idle", pending: Number(snapshot.pendingMessageCount ?? 0) };
  }

  function releaseWaiter(key: string) {
    let touched = false;
    for (const job of Object.values(state.jobs ?? {}) as any[]) {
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

  function allowsJoin(inbound: any) {
    const kind = kindOf({ kind: inbound.kind });
    return kind === "conversation" || kind === "wake";
  }

  /**
   * With a db and the job/row has an address, decide busy by row; otherwise fall back to activeJob on the display key (the no-db unit-test path).
   */
  function keyIsBusy(key: string, job: any = null) {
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
        state.inbox = state.inbox.filter((entry: string) => entry !== pick);
        startJob(state.jobs[pick]);
        continue;
      }
      const index = state.inbox.findIndex((id: string) => {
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

  async function handleNoticeReply(inbound: any, notice: any) {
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
    const job = acceptJob(keyed, { notice }) as any;
    if (guardBacklog(job)) {
      state.inbox = state.inbox.filter((id: string) => id !== job.id);
      job.status = "failed";
      job.error = "queue-backlog";
      job.updatedAt = isoNow();
      persistJob(job);
      delete state.seen[keyed.dedupeId];
      save();
      return "backlog";
    }
    rt.startProgress(job);
    drainInbox();
    return "accepted";
  }

  async function steerTarget(inbound: any) {
    if (!allowsJoin(inbound)) return null;
    const worker = mapGet(workers, inbound.key);
    if (!worker || worker.exited()) return null;
    const activeId = state.convs[inbound.key]?.activeJob;
    const active = activeId ? state.jobs[activeId] : null;
    if (!active || isFinished(active)) return null;
    const snapshot = await probe(inbound.key);
    return snapshot.kind === "busy" ? { worker, job: active } : null;
  }

  async function addReceipt(inbound: any, key = inbound.key ?? null) {
    try {
      const receipt = await adapter.addReceipt({ messageId: inbound.messageId ?? null, channel: inbound.channel ?? null, thread: inbound.thread ?? null, key });
      return receipt ? { ...receipt, messageId: receipt.messageId ?? inbound.messageId ?? null } : null;
    } catch (error: any) {
      log("warn", "receipt-add", String(error?.message ?? error));
      return null;
    }
  }

  async function dropReceipts(job: any) {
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
      } catch (error: any) {
        log("warn", "receipt-remove", String(error?.message ?? error));
      }
    }
  }

  // A wake is the relay's own brief, not a person's message: it steers the words as they
  // are, without a `<message>` block naming a sender who never wrote them.
  async function steerIntoRunning(inbound: any, kind: string) {
    const target = await steerTarget({ ...inbound, kind });
    if (!target) return null;
    const payload = expandAttachments({ prompt: inbound.text, attachments: inbound.attachments });
    let disposition = null;
    try {
      disposition = await target.worker.steer(payload);
    } catch (error: any) {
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
  async function replaceRunningTurn(inbound: any) {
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
    await rt.interrupt(active, { notice: false });
    try {
      await worker.abort?.();
    } catch (error: any) {
      log("warn", "interject-abort", String(error?.message ?? error));
    }
    return true;
  }

  async function deliveredAsSteer(inbound: any) {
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
    } catch (error: any) {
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

  async function handle(inbound: any) {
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

    const job = acceptJob(inbound) as any;
    // Guard before the probe: acceptJob and guardBacklog are synchronous, so no other
    // handler can run drainInbox and start this job before the backlog decision.
    if (guardBacklog(job)) {
      state.inbox = state.inbox.filter((id: string) => id !== job.id);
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
    rt.startProgress(job);
    drainInbox();
    return "accepted";
  }

  function acceptJob(inbound: any, { notice = null }: any = {}) {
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
    rt.pruneSeen();
    save();
    appendLog({ event: "accepted", job: job.id, key: job.key, session: job.session, notice: notice?.id ?? null });
    return job;
  }

  return {
    guardBacklog, takeNote, runtimeInbound, idleReloadDue, prepareTurn, resetConversationSession,
    takeReload, buildPrompt, execute, runTurn, spawnWorker, noteInteractionRequest, applyWorkerResult,
    runRpcJob, isBusyError, isEmptyTurn, mayRetryEmpty, deferJob, drainUnconsumedSteers, startJob,
    probe, releaseWaiter, allowsJoin, keyIsBusy, drainInbox, handleNoticeReply, steerTarget, addReceipt,
    dropReceipts, steerIntoRunning, replaceRunningTurn, deliveredAsSteer, handle, acceptJob,
  };
}