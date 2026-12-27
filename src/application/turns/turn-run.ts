import { INTERACTION_REQUEST } from "../contracts/workers.ts";
import { isConversationCategory, kindOf } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { NARRATION_MIN_CHARS } from "../shared/limits.ts";
import { isBusyError, isEmptyTurn, mayRetryEmpty } from "./turn-rules.ts";
import { TurnPrompt } from "./turn-prompt.ts";
import { TurnResultApplier } from "./turn-result.ts";
import { TurnInteraction } from "./turn-interaction.ts";

const NO_QUOTA_STOP = "rate_limit";

export type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type { TurnWorkerDeps } from "../contracts/turn-deps.ts";
import type { ConversationRecord } from "../../domain/threads/types.ts";
import type {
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

export class TurnRunner {
  private acquireWorker;
  private armStallTimer;
  private clearSyntheticBuffer;
  private clearTurnWaiting;
  private deliverRoundMessage;
  private finishRound;
  private isAnswerSegment;
  private isScheduledLike;
  private loopOfRound;
  private markTurnStarted;
  private markTurnWaiting;
  private rememberDeliveryCtx;
  private roundTargetOf;
  private scheduleIdleClose;
  private sendAnswerSegment;
  private startProgress;
  private attachments;
  private adapter;
  private now;
  private instanceId;
  private log;
  private prompts;
  private children;
  private notes;
  private runtimeInbounds;
  private sessionJobHandlers;
  private progressPromises;
  private mapSet;
  private isoNow;
  private appendLog;
  private sessionBound;
  private readStartTicks;
  private convs;
  private jobs;
  private probe;
  private prepareTurn;
  private buildPrompt;
  idleReloadDue;
  resetConversationSession;
  takeReload;
  private noteInteractionRequest;
  private deferJob;
  private drainUnconsumedSteers;
  private applyWorkerResult;
  constructor(private readonly input: TurnWorkerDeps) {
    this.acquireWorker = this.input.acquireWorker;
    this.armStallTimer = this.input.armStallTimer;
    this.clearSyntheticBuffer = this.input.clearSyntheticBuffer;
    this.clearTurnWaiting = this.input.clearTurnWaiting;
    this.deliverRoundMessage = this.input.deliverRoundMessage;
    this.finishRound = this.input.finishRound;
    this.isAnswerSegment = this.input.isAnswerSegment;
    this.isScheduledLike = this.input.isScheduledLike;
    this.loopOfRound = this.input.loopOfRound;
    this.markTurnStarted = this.input.markTurnStarted;
    this.markTurnWaiting = this.input.markTurnWaiting;
    this.rememberDeliveryCtx = this.input.rememberDeliveryCtx;
    this.roundTargetOf = this.input.roundTargetOf;
    this.scheduleIdleClose = this.input.scheduleIdleClose;
    this.sendAnswerSegment = this.input.sendAnswerSegment;
    this.startProgress = this.input.startProgress;
    this.attachments = this.input.attachments;
    this.adapter = this.input.adapter;
    this.now = this.input.now;
    this.instanceId = this.input.instanceId;
    this.log = this.input.log;
    this.prompts = this.input.prompts;
    this.children = this.input.children;
    this.notes = this.input.notes;
    this.runtimeInbounds = this.input.runtimeInbounds;
    this.sessionJobHandlers = this.input.sessionJobHandlers;
    this.progressPromises = this.input.progressPromises;
    this.mapSet = this.input.mapSet;
    this.isoNow = this.input.isoNow;
    this.appendLog = this.input.appendLog;
    this.sessionBound = this.input.sessionBound;
    this.readStartTicks = this.input.readStartTicks;
    this.convs = this.input.convs;
    this.jobs = this.input.jobs;
    this.probe = this.input.probe;
    const __tmp35 = new TurnPrompt(this.input, { runtimeInbound: this.runtimeInbound });
    this.prepareTurn = __tmp35.prepareTurn;
    this.buildPrompt = __tmp35.buildPrompt;
    this.idleReloadDue = __tmp35.idleReloadDue;
    this.resetConversationSession = __tmp35.resetConversationSession;
    this.takeReload = __tmp35.takeReload;
    const __tmp41 = new TurnInteraction(this.input);
    this.noteInteractionRequest = __tmp41.noteInteractionRequest;
    this.deferJob = __tmp41.deferJob;
    this.drainUnconsumedSteers = __tmp41.drainUnconsumedSteers;
    const __tmp45 = new TurnResultApplier(this.input);
    this.applyWorkerResult = __tmp45.applyWorkerResult;
  }
  takeNote = (job: JobRecord): string | undefined => {
    const note = this.notes.get(job.id);
    this.notes.delete(job.id);
    return note;
  };
  runtimeInbound = (job: JobRecord): JobInboundRecord => {
    const inbound = this.runtimeInbounds.get(job.id);
    if (inbound) return inbound;
    const created: JobInboundRecord = {
      ...job.inbound,
      key: job.key,
      session: job.session,
      noticeId: job.noticeId ?? null,
    };
    this.runtimeInbounds.set(job.id, created);
    return created;
  };
  execute = (job: JobRecord, entry: ConversationRecord): Promise<unknown> => {
    const ready = this.prepareTurn(job, entry);
    if (isPromise(ready)) return ready.then(() => this.runTurn(job, entry));
    return this.runTurn(job, entry);
  };
  runTurn = (job: JobRecord, entry: ConversationRecord): Promise<unknown> => {
    if (!job.loop && job.targetRoundId != null) {
      const loop = this.loopOfRound(job);
      if (loop) {
        job.loop = { ...loop, resume: true };
        this.jobs.save(job);
      }
    }
    const inbound = this.runtimeInbound(job);
    const full = !this.sessionBound(entry);
    if (this.isScheduledLike(job) || kindOf(job) === "loop") {
      const built = this.buildPrompt(job, entry, full);
      const render = (prompt: string) => {
        if (kindOf(job) === "loop" && !String(prompt ?? "").trim()) {
          this.appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
          new Job(job).fail({
            error: "empty-prompt",
            loopRoundStatus: "failed",
            at: this.isoNow(),
          });
          this.jobs.save(job);
          return this.finishRound(job);
        }
        return this.spawnWorker(job, entry, inbound, prompt, false);
      };
      return isPromise(built) ? built.then(render) : render(built);
    }
    if (!full)
      return this.spawnWorker(
        job,
        entry,
        inbound,
        this.prompts.turnMessage({ adapter: this.adapter, inbound }),
        false,
      );
    const built = this.buildPrompt(job, entry, full);
    const run = (prompt: string) => {
      if (String(prompt ?? "").trim()) return this.spawnWorker(job, entry, inbound, prompt, true);
      this.appendLog({ event: "empty-prompt", job: job.id, key: inbound.key });
      return this.applyWorkerResult(job, entry, inbound, {
        code: "E1001",
        raw: "empty-prompt",
        status: "failed",
        error: "empty-prompt",
        started: this.now(),
        mode: "print",
      });
    };
    if (isPromise(built)) return built.then(run);
    return run(built);
  };
  spawnWorker = (
    job: JobRecord,
    entry: ConversationRecord,
    inbound: JobInboundRecord,
    prompt: string,
    full: boolean,
  ): Promise<void> => {
    this.appendLog({
      event: "dispatch",
      job: job.id,
      key: inbound.key,
      session: entry.session,
      full,
      mode: "rpc",
    });
    return this.runRpcJob(job, entry, inbound, prompt, full);
  };
  /**
   * A harness asked for input no thread can render. The worker has already answered the
   * protocol, so the round is not stuck on this request; what is left is telling the model
   * so in the kernel's own words, and stopping a round that keeps asking.
   *
   * One ask: the harness's tool result already says "ask differently"; a worker with a
   * native steer also gets the kernel's note, which is the only voice a pi extension sees.
   * Three asks in one round (`ASK_DECLINE_LIMIT`): stop the round and bill it to E3002.
   */
  runRpcJob = (
    job: JobRecord,
    entry: ConversationRecord,
    inbound: JobInboundRecord,
    prompt: string,
    full: boolean,
  ): Promise<void> => {
    void full;
    const key = inbound.key;
    const started = this.now();
    return (async () => {
      let worker;
      try {
        worker = await this.acquireWorker(key, entry.session, job.chain, inbound, job);
      } catch (error) {
        this.log("error", "rpc-handshake", errorMessage(error));
        this.scheduleIdleClose(key);
        const note = this.takeNote(job);
        if (note)
          return this.applyWorkerResult(job, entry, inbound, {
            code: note,
            status: "cancelled",
            started,
            mode: "rpc",
          });
        return this.applyWorkerResult(job, entry, inbound, {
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
        loop: this.roundTargetOf(job),
        posted: false,
        sent: false,
        messageId: null,
        channel: null,
      };
      if (roundState.loop) {
        const recorded = this.convs.get(key);
        roundState.posted = Boolean(recorded?.messageId);
        roundState.messageId = recorded?.messageId ? String(recorded.messageId) : null;
        roundState.channel = recorded?.channel ? String(recorded.channel) : null;
      }
      const deliverSegments = isConversationCategory(job) && !roundState.loop;
      let settle: ((value: TurnOutcome) => void) | undefined;
      let settled = new Promise<TurnOutcome>((resolve) => (settle = resolve));
      this.clearSyntheticBuffer(key);
      this.rememberDeliveryCtx(key, inbound);
      const onJobEvent = (record: InteractionRecord) => {
        if (record.type === "agent_settled") {
          this.clearTurnWaiting(job);
          // The turn's shape at the moment it settled: how much of the answer the
          // harness actually put on the wire, and which path ended it. Without this
          // a silent round leaves nothing behind to tell "no frames" from "frames lost".
          this.appendLog({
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
          this.markTurnWaiting(job);
          return;
        }
        if (record.type === "turn_start") {
          void this.markTurnStarted(job).catch((error) =>
            this.log("warn", "turn-start", errorMessage(error)),
          );
          return;
        }
        if (record.type === INTERACTION_REQUEST) {
          void this.noteInteractionRequest(job, key, record).catch((error) =>
            this.log("warn", "ask-declined", errorMessage(error)),
          );
          return;
        }
        if (record.type === "tool_execution_start") {
          if (job.waitingFirstFrame)
            void this.markTurnStarted(job).catch((error) =>
              this.log("warn", "turn-start", errorMessage(error)),
            );
          job.activity = {
            at: this.now(),
            open: {
              name: record.toolName ?? null,
              startedAt: this.now(),
              declaredMs: null,
              callIds: [record.toolCallId].filter(Boolean),
              head: headOfArgs(record.args),
              tools: [],
            },
          };
          this.jobs.save(job);
          return;
        }
        if (record.type === "session_activity") {
          // Child-session frames count as progress for stall detection, not as answer text.
          job.activity = { at: this.now(), open: job.activity?.open ?? null };
          this.jobs.save(job);
          return;
        }
        if (record.type === "tool_execution_end") {
          job.activity = { at: this.now(), open: null };
          this.jobs.save(job);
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
            void this.markTurnStarted(job).catch((error) =>
              this.log("warn", "turn-start", errorMessage(error)),
            );
          } else {
            job.activity = { at: this.now(), open: job.activity?.open ?? null };
            this.jobs.save(job);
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
            this.appendLog({
              event: "answer-segment",
              job: job.id,
              key: job.key,
              index: segment.index,
              chars: text.length,
              stopReason: reason,
            });
            run.sending = run.sending.then(() => this.sendAnswerSegment(job, segment, run));
            return;
          }
          if (!this.isAnswerSegment(reason, text)) {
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
          this.appendLog({
            event: "answer-segment",
            job: job.id,
            key: job.key,
            index: segment.index,
            chars: text.length,
            stopReason: reason,
          });
          if (reason === "length")
            this.appendLog({
              event: "answer-truncated",
              job: job.id,
              key: job.key,
              index: segment.index,
            });
          if (deliverSegments) {
            run.sending = run.sending.then(() => this.sendAnswerSegment(job, segment, run));
            return;
          }
          if (roundState.loop) {
            run.sending = run.sending.then(() =>
              this.deliverRoundMessage(job, segment, run, roundState),
            );
          }
        }
      };
      this.sessionJobHandlers.set(key, onJobEvent);
      const offExit = worker.onExit(({ code, signal }) => settle!({ exit: true, code, signal }));
      this.mapSet(this.children, key, worker);
      new Job(job).bindLease({
        pid: worker.pid ?? null,
        startTicks: worker.pid ? this.readStartTicks(worker.pid) : null,
        startedAt: this.now(),
        poolId: worker.poolId ?? null,
        sessionId: worker.acpSessionId ?? null,
        instanceId: this.instanceId,
      });
      job.startedAt = started;
      job.updatedAt = this.isoNow();
      this.jobs.save(job);
      this.armStallTimer(job, key);
      // One reaction per turn. Reply paths set it after the backlog guard; jobs created
      // outside those paths (loop, steer-resend, stall-restart, deferred retry, scheduled)
      // get it here. Do not set waitingFirstFrame here — only turn_waiting does.
      if (!this.progressPromises.has(job.id)) this.startProgress(job);

      let disposition = "started";
      try {
        disposition = await worker.prompt(
          this.attachments.expandAttachments({
            prompt,
            attachments: inbound.attachments,
            includeText: false,
          }),
        );
      } catch (error) {
        if (isBusyError(error)) {
          this.deferJob(job);
          return;
        }
        this.sessionJobHandlers.delete(key);
        offExit();
        this.scheduleIdleClose(key);
        const note = this.takeNote(job);
        if (note)
          return this.applyWorkerResult(job, entry, inbound, {
            code: note,
            status: "cancelled",
            started,
            mode: "rpc",
          });
        return this.applyWorkerResult(job, entry, inbound, {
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
        job.updatedAt = this.isoNow();
        this.jobs.save(job);
        run.text = "";
        run.stopReason = null;
        run.segments = [];
        run.index = 0;
        run.undelivered = [];
        settled = new Promise<TurnOutcome>((resolve) => (settle = resolve));
        try {
          await worker.prompt({ text: this.prompts.message("ask-unavailable.md") });
          outcome = await settled;
          await run.sending;
        } catch (error) {
          this.log("warn", "ask-restart", errorMessage(error));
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
          this.appendLog({ event: "empty-retry-skipped", job: job.id, key, reason, ...extra });
        let retry = false;
        if (this.convs.get(key)?.activeJob !== job.id) {
          skip("not-owner");
        } else {
          const probed = await this.probe(key);
          if (probed.kind !== "idle") {
            skip(probed.kind);
          } else if (probed.pending > 0) {
            skip("pending", { pending: probed.pending });
          } else {
            retry = true;
          }
        }
        if (retry) {
          new Job(job).markEmptyRetry({ at: this.isoNow() });
          this.jobs.save(job);
          this.appendLog({
            event: "empty-retry",
            job: job.id,
            key,
            stopReason: run.stopReason ?? null,
          });
          run.text = "";
          run.stopReason = null;
          run.segments = [];
          run.index = 0;
          run.undelivered = [];
          settled = new Promise((resolve) => (settle = resolve));
          try {
            await worker.prompt({ text: this.prompts.message("empty-retry.md") });
            outcome = await settled;
            await run.sending;
          } catch (error) {
            this.log("warn", "empty-retry", errorMessage(error));
          }
        }
      }
      // Drop the job handler but keep the durable session delivery listener for auto-wake.
      this.sessionJobHandlers.delete(key);
      offExit();
      this.scheduleIdleClose(key);
      const note = this.takeNote(job);
      await this.drainUnconsumedSteers(job, worker);
      // Why the harness stopped lives on the settled record, not always on a frame: a
      // turn that died before its first frame never wrote a stopReason into the run.
      const stopReason = run.stopReason ?? outcome.stopReason ?? null;
      if (note)
        return this.applyWorkerResult(job, entry, inbound, {
          code: note,
          status: "cancelled",
          started,
          mode: "rpc",
        });
      if (outcome.handled)
        return this.applyWorkerResult(job, entry, inbound, {
          status: "answered",
          started,
          mode: "rpc",
          handled: true,
        });
      if (outcome.exit) {
        const tail = worker.stderrTail().trim().split("\n").slice(-10).join("\n");
        return this.applyWorkerResult(job, entry, inbound, {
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
          return this.applyWorkerResult(job, entry, inbound, {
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
          return this.applyWorkerResult(job, entry, inbound, {
            text: roundSent ? run.text : null,
            status: "failed",
            started,
            mode: "rpc",
            delivered: true,
          });
        }
        return this.applyWorkerResult(job, entry, inbound, {
          code: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          raw: run.text || `stop=${stopReason ?? "aborted"}`,
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      if (pendingAnswer)
        return this.applyWorkerResult(job, entry, inbound, {
          text: pendingAnswer,
          status: "answered",
          started,
          mode: "rpc",
        });
      if (deliveredSegments)
        return this.applyWorkerResult(job, entry, inbound, {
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
          return this.applyWorkerResult(job, entry, inbound, {
            text: "",
            status: "answered",
            started,
            mode: "rpc",
          });
        return this.applyWorkerResult(job, entry, inbound, {
          code: stopReason === NO_QUOTA_STOP ? "E3003" : "E3001",
          raw: `stop=${stopReason ?? "stop"}`,
          status: "failed",
          started,
          mode: "rpc",
        });
      }
      if (roundPosted)
        return this.applyWorkerResult(job, entry, inbound, {
          text: run.text,
          status: "answered",
          started,
          mode: "rpc",
          delivered: true,
        });
      return this.applyWorkerResult(job, entry, inbound, {
        text: run.text,
        status: "answered",
        started,
        mode: "rpc",
      });
    })();
  };
}
