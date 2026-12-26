import { INTERACTION_REQUEST } from "../contracts/workers.ts";
import { isConversationCategory, kindOf } from "../../domain/jobs/model.ts";
import { NARRATION_MIN_CHARS } from "../shared/limits.ts";
import { isBusyError, isEmptyTurn, mayRetryEmpty } from "./turn-rules.ts";
import { createTurnPrompt } from "./turn-prompt.ts";
import { createTurnResult } from "./turn-result.ts";
import { createTurnInteraction } from "./turn-interaction.ts";

const NO_QUOTA_STOP = "rate_limit";

export type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type {
  ConversationRecord,
  DeliverySegment,
  InteractionRecord,
  JobInboundRecord,
  JobRecord,
  RoundState,
  TurnOutcome,
  TurnRunRecord,
} from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { headOfArgs } from "../shared/worker-signals.ts";

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return Boolean(value && typeof (value as Promise<T>).then === "function");
}

function createTurnWorkerImpl(input: TurnWorkerDeps) {
  const {
    acquireWorker,
    armStallTimer,
    clearSyntheticBuffer,
    clearTurnWaiting,
    deliverRoundMessage,
    finishRound,
    isAnswerSegment,
    isScheduledLike,
    loopOfRound,
    markTurnStarted,
    markTurnWaiting,
    rememberDeliveryCtx,
    roundTargetOf,
    scheduleIdleClose,
    sendAnswerSegment,
    startProgress,
  } = input;
  const {
    attachments,
    adapter,
    now,
    instanceId,
    log,
    prompts,
    children,
    notes,
    runtimeInbounds,
    sessionJobHandlers,
    progressPromises,
    mapSet,
    isoNow,
    appendLog,
    sessionBound,
    readStartTicks,
    convs,
    jobs,
    probe,
  } = input;

  function takeNote(job: JobRecord): string | undefined {
    const note = notes.get(job.id);
    notes.delete(job.id);
    return note;
  }

  function runtimeInbound(job: JobRecord): JobInboundRecord {
    const inbound = runtimeInbounds.get(job.id);
    if (inbound) return inbound;
    const created: JobInboundRecord = {
      ...job.inbound,
      key: job.key,
      session: job.session,
      noticeId: job.noticeId ?? null,
    };
    runtimeInbounds.set(job.id, created);
    return created;
  }

  /**
   * Is the idle mark due? Without a harness handle there is no context to drop, so it does not count.
   * The clock takes the moment the last round ended, not the thread's last message — the user just speaking does not mean the session is still hot.
   */
  const { prepareTurn, buildPrompt, idleReloadDue, resetConversationSession, takeReload } =
    createTurnPrompt(input, { runtimeInbound });

  const { noteInteractionRequest, deferJob, drainUnconsumedSteers } = createTurnInteraction(input);
  const { applyWorkerResult } = createTurnResult(input);

  function execute(job: JobRecord, entry: ConversationRecord): Promise<unknown> {
    const ready = prepareTurn(job, entry);
    if (isPromise(ready)) return ready.then(() => runTurn(job, entry));
    return runTurn(job, entry);
  }

  function runTurn(job: JobRecord, entry: ConversationRecord): Promise<unknown> {
    if (!job.loop && job.targetRoundId != null) {
      const loop = loopOfRound(job);
      if (loop) {
        job.loop = { ...loop, resume: true };
        jobs.save(job);
      }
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
          jobs.save(job);
          return finishRound(job);
        }
        return spawnWorker(job, entry, inbound, prompt, false);
      };
      return isPromise(built) ? built.then(render) : render(built);
    }
    if (!full)
      return spawnWorker(job, entry, inbound, prompts.turnMessage({ adapter, inbound }), false);
    const built = buildPrompt(job, entry, full);
    const run = (prompt: string) => {
      if (String(prompt ?? "").trim()) return spawnWorker(job, entry, inbound, prompt, true);
      appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
      job.error = "empty-prompt";
      return applyWorkerResult(job, entry, inbound, {
        code: "E1001",
        raw: "empty-prompt",
        status: "failed",
        started: now(),
        mode: "print",
      });
    };
    if (isPromise(built)) return built.then(run);
    return run(built);
  }

  function spawnWorker(
    job: JobRecord,
    entry: ConversationRecord,
    inbound: JobInboundRecord,
    prompt: string,
    full: boolean,
  ): Promise<void> {
    appendLog({
      event: "dispatch",
      job: job.id,
      key: inbound.key,
      session: entry.session,
      full,
      mode: "rpc",
    });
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
  function runRpcJob(
    job: JobRecord,
    entry: ConversationRecord,
    inbound: JobInboundRecord,
    prompt: string,
    full: boolean,
  ): Promise<void> {
    void full;
    const key = inbound.key;
    const started = now();
    return (async () => {
      let worker;
      try {
        worker = await acquireWorker(key, entry.session, job.chain, inbound, job);
      } catch (error) {
        log("error", "rpc-handshake", errorMessage(error));
        scheduleIdleClose(key);
        const note = takeNote(job);
        if (note)
          return applyWorkerResult(job, entry, inbound, {
            code: note,
            status: "cancelled",
            started,
            mode: "rpc",
          });
        return applyWorkerResult(job, entry, inbound, {
          code: "E2001",
          raw: errorMessage(error),
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      const run: TurnRunRecord = {
        text: "",
        stopReason: null,
        segments: [],
        undelivered: [],
        sending: Promise.resolve(),
        index: 0,
      };
      const roundState: RoundState = {
        loop: roundTargetOf(job),
        posted: false,
        sent: false,
        messageId: null,
        channel: null,
      };
      if (roundState.loop) {
        const recorded = convs.get(key);
        roundState.posted = Boolean(recorded?.messageId);
        roundState.messageId = recorded?.messageId ? String(recorded.messageId) : null;
        roundState.channel = recorded?.channel ? String(recorded.channel) : null;
      }
      const deliverSegments = isConversationCategory(job) && !roundState.loop;
      let settle: ((value: TurnOutcome) => void) | undefined;
      let settled = new Promise<TurnOutcome>((resolve) => (settle = resolve));
      clearSyntheticBuffer(key);
      rememberDeliveryCtx(key, inbound);
      const onJobEvent = (record: InteractionRecord) => {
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
          settle!({
            aborted: Boolean(record.aborted) || job.status === "interrupted",
            stopReason: record.stopReason ?? null,
          });
          return;
        }
        if (record.type === "turn_waiting") {
          markTurnWaiting(job);
          return;
        }
        if (record.type === "turn_start") {
          void markTurnStarted(job).catch((error) =>
            log("warn", "turn-start", errorMessage(error)),
          );
          return;
        }
        if (record.type === INTERACTION_REQUEST) {
          void noteInteractionRequest(job, key, record).catch((error) =>
            log("warn", "ask-declined", errorMessage(error)),
          );
          return;
        }
        if (record.type === "tool_execution_start") {
          if (job.waitingFirstFrame)
            void markTurnStarted(job).catch((error) =>
              log("warn", "turn-start", errorMessage(error)),
            );
          job.activity = {
            at: now(),
            open: {
              name: record.toolName ?? null,
              startedAt: now(),
              declaredMs: null,
              callIds: [record.toolCallId].filter(Boolean),
              head: headOfArgs(record.args),
              tools: [],
            },
          };
          jobs.save(job);
          return;
        }
        if (record.type === "session_activity") {
          // Child-session frames count as progress for stall detection, not as answer text.
          job.activity = { at: now(), open: job.activity?.open ?? null };
          jobs.save(job);
          return;
        }
        if (record.type === "tool_execution_end") {
          job.activity = { at: now(), open: null };
          jobs.save(job);
          return;
        }
        if (
          record.type === "message_start" ||
          record.type === "message_update" ||
          record.type === "turn_end"
        ) {
          if (
            job.waitingFirstFrame &&
            (record.type === "message_start" || record.type === "message_update")
          ) {
            void markTurnStarted(job).catch((error) =>
              log("warn", "turn-start", errorMessage(error)),
            );
          } else {
            job.activity = { at: now(), open: job.activity?.open ?? null };
            jobs.save(job);
          }
          return;
        }
        if (record.type === "message_end" && record.message?.role === "assistant") {
          const content = Array.isArray(record.message?.content) ? record.message.content : [];
          const reason = record.message?.stopReason ?? null;
          const text = content
            .filter((part) => part && part.type === "text")
            .map((part) => part.text ?? "")
            .join("");
          if (reason === "toolUse") {
            const substantial = String(text ?? "").trim().length >= NARRATION_MIN_CHARS;
            if (!substantial || !deliverSegments) return;
            run.index += 1;
            const segment: DeliverySegment = { index: run.index, text, stopReason: reason };
            run.segments.push(segment);
            appendLog({
              event: "answer-segment",
              job: job.id,
              key: job.key,
              index: segment.index,
              chars: text.length,
              stopReason: reason,
            });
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
          const segment: DeliverySegment = { index: run.index, text, stopReason: reason };
          run.segments.push(segment);
          appendLog({
            event: "answer-segment",
            job: job.id,
            key: job.key,
            index: segment.index,
            chars: text.length,
            stopReason: reason,
          });
          if (reason === "length")
            appendLog({
              event: "answer-truncated",
              job: job.id,
              key: job.key,
              index: segment.index,
            });
          if (deliverSegments) {
            run.sending = run.sending.then(() => sendAnswerSegment(job, segment, run));
            return;
          }
          if (roundState.loop) {
            run.sending = run.sending.then(() =>
              deliverRoundMessage(job, segment, run, roundState),
            );
          }
        }
      };
      sessionJobHandlers.set(key, onJobEvent);
      const offExit = worker.onExit(({ code, signal }) => settle!({ exit: true, code, signal }));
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
      jobs.save(job);
      armStallTimer(job, key);
      // One reaction per turn. Reply paths set it after the backlog guard; jobs created
      // outside those paths (loop, steer-resend, stall-restart, deferred retry, scheduled)
      // get it here. Do not set waitingFirstFrame here — only turn_waiting does.
      if (!progressPromises.has(job.id)) startProgress(job);

      let disposition = "started";
      try {
        disposition = await worker.prompt(
          attachments.expandAttachments({
            prompt,
            attachments: inbound.attachments,
            includeText: false,
          }),
        );
      } catch (error) {
        if (isBusyError(error)) {
          deferJob(job);
          return;
        }
        sessionJobHandlers.delete(key);
        offExit();
        scheduleIdleClose(key);
        const note = takeNote(job);
        if (note)
          return applyWorkerResult(job, entry, inbound, {
            code: note,
            status: "cancelled",
            started,
            mode: "rpc",
          });
        return applyWorkerResult(job, entry, inbound, {
          code: "E3001",
          raw: errorMessage(error),
          status: "failed",
          started,
          mode: "rpc",
        });
      }

      let outcome: TurnOutcome = disposition === "handled" ? { handled: true } : await settled;
      await run.sending;
      // An ask cancelled the turn (see noteInteractionRequest). The round is not over: the
      // harness is idle now, and the note says who saw the question. Its answer is the round's.
      // A further ask in that answer cancels it again; `ASK_DECLINE_LIMIT` ends the loop.
      while (job.askRestart && !outcome.handled) {
        delete job.askRestart;
        job.updatedAt = isoNow();
        jobs.save(job);
        run.text = "";
        run.stopReason = null;
        run.segments = [];
        run.index = 0;
        run.undelivered = [];
        settled = new Promise<TurnOutcome>((resolve) => (settle = resolve));
        try {
          await worker.prompt({ text: prompts.message("ask-unavailable.md") });
          outcome = await settled;
          await run.sending;
        } catch (error) {
          log("warn", "ask-restart", errorMessage(error));
          break;
        }
      }
      // A terminal that arrives with zero content frames means the harness finished the
      // round without putting a single character on the wire. That is not a model choosing
      // silence (that is NOOP, and NOOP is text); it is a lost answer. Ask once more before
      // billing the round as an empty one — the harness keeps its session, so "again" is cheap.
      // A spent quota is the exception: the reason is on the settled record, and asking
      // again only buys the same refusal.
      if (
        isEmptyTurn(run, outcome, worker) &&
        mayRetryEmpty(job) &&
        (run.stopReason ?? outcome.stopReason) !== NO_QUOTA_STOP
      ) {
        const skip = (reason: string, extra: Record<string, unknown> = {}) =>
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
          jobs.save(job);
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
            log("warn", "empty-retry", errorMessage(error));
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
      if (note)
        return applyWorkerResult(job, entry, inbound, {
          code: note,
          status: "cancelled",
          started,
          mode: "rpc",
        });
      if (outcome.handled)
        return applyWorkerResult(job, entry, inbound, {
          status: "answered",
          started,
          mode: "rpc",
          handled: true,
        });
      if (outcome.exit) {
        const tail = worker.stderrTail().trim().split("\n").slice(-10).join("\n");
        return applyWorkerResult(job, entry, inbound, {
          code: "E2002",
          raw: tail || null,
          status: "failed",
          started,
          mode: "rpc",
          exit: outcome.code ?? null,
          killed: true,
        });
      }
      const pendingAnswer = run.undelivered.join("\n\n");
      const deliveredSegments = deliverSegments && run.segments.length > 0;
      const roundPosted = roundState.posted;
      const roundSent = roundState.sent;
      if (outcome.aborted || stopReason === "error") {
        if (pendingAnswer) {
          return applyWorkerResult(job, entry, inbound, {
            text: pendingAnswer,
            status: "failed",
            started,
            mode: "rpc",
            delivered: deliveredSegments,
          });
        }
        // What was already delivered is not followed by a code; a turn that produced
        // nothing at all ends with E3001 and keeps the reason in job.raw.
        if (deliveredSegments || roundSent) {
          return applyWorkerResult(job, entry, inbound, {
            text: roundSent ? run.text : null,
            status: "failed",
            started,
            mode: "rpc",
            delivered: true,
          });
        }
        return applyWorkerResult(job, entry, inbound, {
          code: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          raw: run.text || `stop=${stopReason ?? "aborted"}`,
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      if (pendingAnswer)
        return applyWorkerResult(job, entry, inbound, {
          text: pendingAnswer,
          status: "answered",
          started,
          mode: "rpc",
        });
      if (deliveredSegments)
        return applyWorkerResult(job, entry, inbound, {
          text: null,
          status: "answered",
          started,
          mode: "rpc",
          delivered: true,
        });
      if (!run.text) {
        // A loop round with nothing to say is a quiet round, not a failure. A harness that
        // spent its quota is not quiet though: it is a failed round, and three of them pause
        // the loop instead of burning schedule slots in silence.
        if (kindOf(job) === "loop" && stopReason !== NO_QUOTA_STOP)
          return applyWorkerResult(job, entry, inbound, {
            text: "",
            status: "answered",
            started,
            mode: "rpc",
          });
        return applyWorkerResult(job, entry, inbound, {
          code: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          raw: `stop=${stopReason ?? "stop"}`,
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      if (roundPosted)
        return applyWorkerResult(job, entry, inbound, {
          text: run.text,
          status: "answered",
          started,
          mode: "rpc",
          delivered: true,
        });
      return applyWorkerResult(job, entry, inbound, {
        text: run.text,
        status: "answered",
        started,
        mode: "rpc",
      });
    })();
  }

  // A harness that says "still processing" never costs the message: the job goes back
  // to queued, retries after a backoff, and produces no conversation text at all.
  return {
    takeNote,
    runtimeInbound,
    idleReloadDue,
    prepareTurn,
    resetConversationSession,
    takeReload,
    buildPrompt,
    execute,
    runTurn,
    spawnWorker,
    noteInteractionRequest,
    applyWorkerResult,
    runRpcJob,
    isBusyError,
    isEmptyTurn,
    mayRetryEmpty,
    deferJob,
    drainUnconsumedSteers,
  };
}

export class TurnRunner {
  private readonly impl: ReturnType<typeof createTurnWorkerImpl>;
  constructor(deps: TurnWorkerDeps) {
    this.impl = createTurnWorkerImpl(deps);
  }
  takeNote = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["takeNote"]>) =>
    this.impl.takeNote(...args);
  runtimeInbound = (
    ...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["runtimeInbound"]>
  ) => this.impl.runtimeInbound(...args);
  idleReloadDue = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["idleReloadDue"]>) =>
    this.impl.idleReloadDue(...args);
  prepareTurn = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["prepareTurn"]>) =>
    this.impl.prepareTurn(...args);
  resetConversationSession = (
    ...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["resetConversationSession"]>
  ) => this.impl.resetConversationSession(...args);
  takeReload = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["takeReload"]>) =>
    this.impl.takeReload(...args);
  buildPrompt = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["buildPrompt"]>) =>
    this.impl.buildPrompt(...args);
  execute = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["execute"]>) =>
    this.impl.execute(...args);
  runTurn = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["runTurn"]>) =>
    this.impl.runTurn(...args);
  spawnWorker = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["spawnWorker"]>) =>
    this.impl.spawnWorker(...args);
  noteInteractionRequest = (
    ...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["noteInteractionRequest"]>
  ) => this.impl.noteInteractionRequest(...args);
  applyWorkerResult = (
    ...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["applyWorkerResult"]>
  ) => this.impl.applyWorkerResult(...args);
  runRpcJob = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["runRpcJob"]>) =>
    this.impl.runRpcJob(...args);
  isBusyError = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["isBusyError"]>) =>
    this.impl.isBusyError(...args);
  isEmptyTurn = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["isEmptyTurn"]>) =>
    this.impl.isEmptyTurn(...args);
  mayRetryEmpty = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["mayRetryEmpty"]>) =>
    this.impl.mayRetryEmpty(...args);
  deferJob = (...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["deferJob"]>) =>
    this.impl.deferJob(...args);
  drainUnconsumedSteers = (
    ...args: Parameters<ReturnType<typeof createTurnWorkerImpl>["drainUnconsumedSteers"]>
  ) => this.impl.drainUnconsumedSteers(...args);
}
