import { log } from "../shared/log.ts";
import { INTERACTION_REQUEST, workerKindFromBin } from "../contracts/workers.ts";
import type {
  DeliverySegment,
  InteractionRecord,
  JobInboundRecord,
  JobRecord,
  TurnInbound,
  TurnRunRecord,
  WorkerFactory,
  WorkerHandle,
} from "../contracts/runtime.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { Thread } from "../../domain/threads/entity.ts";
import { NARRATION_MIN_CHARS } from "../shared/limits.ts";

export type { WorkersDeps } from "./workers-deps.ts";
import type { WorkersDeps } from "./workers-deps.ts";
import { WorkerIdleController } from "./worker-idle.ts";
import { WorkerDelivery } from "./worker-delivery.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

import type { WorkerPort } from "../contracts/worker-port.ts";

export class WorkersRuntime implements WorkerPort {
  private drainInbox;
  private isAnswerSegment;
  private keyIsBusy;
  private sendAnswerSegment;
  private adapter;
  private config;
  private deps;
  private now;
  private spawn;
  private timings;
  private workerIdleMs;
  private syntheticSettleMs;
  private isoNow;
  private appendLog;
  private botIdOfJob;
  private instanceId;
  private jobs;
  private convs;
  attachSessionDelivery;
  rememberDeliveryCtx;
  deliveryInboundFor;
  assistantTextOf;
  private workerRuntime;
  clearIdleTimer;
  clearSyntheticBuffer;
  scheduleIdleClose;
  constructor(private readonly input: WorkersDeps) {
    this.drainInbox = this.input.ops.drainInbox;
    this.isAnswerSegment = this.input.platform.isAnswerSegment;
    this.keyIsBusy = this.input.ops.keyIsBusy;
    this.sendAnswerSegment = this.input.ops.sendAnswerSegment;
    this.adapter = this.input.platform.adapter;
    this.config = this.input.platform.config;
    this.deps = this.input.stores.deps;
    this.now = this.input.clock.now;
    this.spawn = this.input.ops.spawn;
    this.timings = this.input.clock.timings;
    this.workerIdleMs = this.input.clock.workerIdleMs;
    this.syntheticSettleMs = this.input.clock.syntheticSettleMs;
    this.isoNow = this.input.clock.isoNow;
    this.appendLog = this.input.platform.appendLog;
    this.botIdOfJob = this.input.platform.botIdOfJob;
    this.instanceId = this.input.clock.instanceId;
    this.jobs = this.input.stores.jobs;
    this.convs = this.input.stores.convs;
    const deliveryTools = new WorkerDelivery(this.input, {
      handleSessionOrphanEvent: this.handleSessionOrphanEvent,
    });
    this.attachSessionDelivery = deliveryTools.attachSessionDelivery;
    this.rememberDeliveryCtx = deliveryTools.rememberDeliveryCtx;
    this.deliveryInboundFor = deliveryTools.deliveryInboundFor;
    this.assistantTextOf = deliveryTools.assistantTextOf;
    this.workerRuntime = this.input.ops.workerRuntime;
    const idleTools = new WorkerIdleController(this.input);
    this.clearIdleTimer = idleTools.clearIdleTimer;
    this.clearSyntheticBuffer = idleTools.clearSyntheticBuffer;
    this.scheduleIdleClose = idleTools.scheduleIdleClose;
  }
  syntheticJobFor = (key: string): JobRecord | null => {
    const buf = this.input.stores.runtime.syntheticFor(key);
    const job = buf?.jobId ? this.jobs.get(buf.jobId) : null;
    return job && !isFinished(job) ? job : null;
  };
  /**
   * An auto-wake turn opens an ephemeral conversation job on its first assistant text frame.
   * Owning the conversation activeJob is what serialises the next user message behind it
   * (drainInbox refuses a busy key) and keeps the idle clock from closing the session.
   */
  openSyntheticJob = (key: string): JobRecord | null => {
    const existing = this.syntheticJobFor(key);
    if (existing) return existing;
    if (this.keyIsBusy(key)) return null;
    const inbound = this.deliveryInboundFor(key);
    const worker = this.input.stores.runtime.workerFor(key);
    const created = this.jobs.build(inbound, this.isoNow, {
      ephemeral: true,
      status: "running",
      instanceId: this.instanceId,
      lease: {
        pid: worker?.pid ?? null,
        startTicks: null,
        startedAt: this.now(),
        poolId: worker?.poolId ?? null,
        sessionId: worker?.acpSessionId ?? null,
        instanceId: this.instanceId,
      },
      startedAt: this.now(),
      updatedAt: this.isoNow(),
    });
    const job = this.jobs.add(created);
    const entry =
      this.convs.get(key) ??
      this.convs.ensure(key, { session: key, rootText: inbound.rootText ?? "" });
    if (entry) new Thread(entry).setActiveJob(job.id);
    this.input.stores.runtime.markRunning(job.id);
    const buf = this.input.stores.runtime.syntheticFor(key);
    if (buf) buf.deadline = buf.deadline ?? this.now() + this.timings.syntheticToolMaxMs;
    this.input.stores.runtime.workerFor(key)?.setWakeBusy?.(true);
    this.appendLog({ event: "synthetic-open", job: job.id, key });
    return job;
  };
  finishSyntheticJob = async (key: string): Promise<void> => {
    const buf = this.input.stores.runtime.syntheticFor(key);
    if (!buf) return;
    if (buf.timer) this.input.clock.timers.clearTimeout(buf.timer);
    this.input.stores.runtime.dropSynthetic(key);
    const job = buf.jobId ? this.jobs.get(buf.jobId) : null;
    if (!job) return;
    const entry = this.convs.get(key);
    const text = String(buf.text ?? "").trim();
    const run: TurnRunRecord = buf.run ?? {
      text: "",
      stopReason: null,
      segments: [],
      undelivered: [],
      sending: Promise.resolve(),
      index: 0,
    };
    try {
      await run.sending;
      if (!text && !run.index) {
        this.appendLog({ event: "answer-quiet", job: job.id, key, index: 1, chars: text.length });
        new Job(job).markQuiet({ at: this.isoNow() });
      } else {
        if (text) {
          if (text === this.input.stores.runtime.lastTextFor(key)) {
            this.appendLog({ event: "synthetic-duplicate", job: job.id, key, chars: text.length });
          }
          run.index += 1;
          await this.sendAnswerSegment(job, { index: run.index, text, stopReason: "stop" }, run);
        }
        if (run.undelivered.length) {
          new Job(job).fail({
            error: "synthetic-delivery",
            answer: run.undelivered.join("\n\n"),
            at: this.isoNow(),
          });
        } else {
          new Job(job).markDelivered({ at: this.isoNow(), answer: text || null });
        }
      }
    } catch (error) {
      new Job(job).fail({ error: errorMessage(error), at: this.isoNow() });
      this.appendLog({ event: "synthetic-failed", job: job.id, key, error: job.error });
    } finally {
      this.input.stores.runtime.unmarkRunning(job.id);
      this.input.stores.runtime.workerFor(key)?.setWakeBusy?.(false);
      if (entry?.activeJob === job.id) {
        new Thread(entry).setActiveJob(null);
        this.convs.save(entry);
      }
      new Job(job).touch(this.isoNow());
      this.jobs.save(job);
      new Job(job).setElapsed(this.now() - (job.startedAt ?? this.now()));
      this.appendLog({ event: "synthetic-close", job: job.id, key, status: job.status });
      this.scheduleIdleClose(key);
      this.drainInbox();
    }
  };
  armSyntheticSettle = (key: string): void => {
    const buf = this.input.stores.runtime.syntheticFor(key);
    if (!buf || !buf.jobId) return;
    if (buf.timer) this.input.clock.timers.clearTimeout(buf.timer);
    // An open tool pauses the silence timer, but syntheticToolMaxMs is a hard cap: an agent that
    // never sends a terminal must not hold the conversation activeJob forever.
    const deadline = buf.deadline ?? this.now() + this.timings.syntheticToolMaxMs;
    buf.deadline = deadline;
    const delay = buf.openTool ? Math.max(1, deadline - this.now()) : this.syntheticSettleMs;
    buf.timer = this.input.clock.timers.setTimeout(() => {
      if (buf.openTool && this.now() < deadline) {
        this.armSyntheticSettle(key);
        return;
      }
      void this.finishSyntheticJob(key).catch((error) =>
        log("warn", "synthetic-settle", errorMessage(error)),
      );
    }, delay);
    buf.timer.unref?.();
  };
  markSyntheticTool = (key: string, open: boolean): void => {
    const buf = this.input.stores.runtime.syntheticFor(key);
    if (!buf) return; // no wake turn in flight yet
    buf.openTool = Boolean(open);
    this.input.stores.runtime.setSynthetic(key, buf);
    if (buf.jobId) this.armSyntheticSettle(key);
  };
  handleSessionOrphanEvent = async (key: string, record: InteractionRecord): Promise<void> => {
    const type = record?.type;
    if (type === "session_activity") {
      // Child-session frames: activity only, never text and never a delivery.
      if (this.input.stores.runtime.syntheticFor(key)) this.armSyntheticSettle(key);
      return;
    }
    if (type === "tool_execution_start") {
      this.markSyntheticTool(key, true);
      return;
    }
    if (type === "tool_execution_end") {
      this.markSyntheticTool(key, false);
      return;
    }
    if (type === INTERACTION_REQUEST) {
      // An auto-wake turn has no job yet, so there is nothing to steer or bill: record it
      // and leave the tool result to tell the model. Silence here is what hid the first one.
      this.appendLog({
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
      const status = String(
        record.tool?.status ?? record.tool?.toolCall?.status ?? "",
      ).toLowerCase();
      this.markSyntheticTool(
        key,
        !["completed", "failed", "cancelled", "canceled"].includes(status),
      );
      return;
    }
    if (type === "agent_settled") {
      await this.finishSyntheticJob(key);
      return;
    }
    if (type === "message_end" && record.message?.role === "assistant") {
      const reason = record.message?.stopReason ?? null;
      const body = this.assistantTextOf(record);
      if (!this.isAnswerSegment(reason, body)) {
        // A tool boundary ends a message but not the turn. Substantial narration posts now
        // as its own message; short narration is dropped.
        if (reason === "toolUse") {
          const held = this.input.stores.runtime.syntheticFor(key);
          if (held) held.text = "";
          if (String(body ?? "").trim().length < NARRATION_MIN_CHARS) return;
          const job = this.openSyntheticJob(key);
          if (!job) return;
          const buf = this.input.stores.runtime.syntheticFor(key) ?? {
            text: "",
            timer: null,
            openTool: false,
          };
          buf.jobId = job.id;
          buf.text = "";
          buf.run = buf.run ?? {
            text: "",
            stopReason: null,
            segments: [],
            undelivered: [],
            sending: Promise.resolve(),
            index: 0,
          };
          this.input.stores.runtime.setSynthetic(key, buf);
          const run = buf.run;
          run.index += 1;
          const segment: DeliverySegment = { index: run.index, text: body, stopReason: reason };
          this.appendLog({
            event: "answer-segment",
            job: job.id,
            key,
            index: segment.index,
            chars: body.length,
            stopReason: reason,
          });
          run.sending = run.sending.then(() => this.sendAnswerSegment(job, segment, run));
          this.armSyntheticSettle(key);
        }
        return;
      }
      const job = this.openSyntheticJob(key);
      if (!job) return;
      const buf = this.input.stores.runtime.syntheticFor(key) ?? {
        text: "",
        timer: null,
        openTool: false,
      };
      buf.jobId = job.id;
      buf.text = body;
      buf.openTool = false;
      this.input.stores.runtime.setSynthetic(key, buf);
      await this.finishSyntheticJob(key);
      return;
    }
    if (type === "turn_start" || type === "message_start") return;
    if (type !== "message_update") return;
    const text = this.assistantTextOf(record).trim();
    if (!text) return;
    // First assistant text frame of an unowned turn: this is the synthetic job's start.
    const job = this.openSyntheticJob(key);
    if (!job) return;
    const buf = this.input.stores.runtime.syntheticFor(key) ?? {
      text: "",
      timer: null,
      openTool: false,
    };
    buf.jobId = job.id;
    buf.text = text;
    buf.openTool = false;
    this.input.stores.runtime.setSynthetic(key, buf);
    this.armSyntheticSettle(key);
  };
  workerFactoryFor = (kind: string): WorkerFactory => {
    if (this.deps.workerFactory) return this.deps.workerFactory;
    if (typeof this.deps.workerFactoryForKind === "function")
      return this.deps.workerFactoryForKind({ kind });
    throw new Error(`worker factory not configured: ${kind}`);
  };
  acquireWorker = async (
    key: string,
    session: string,
    chain: number,
    inbound: TurnInbound | JobInboundRecord | null = null,
    job: JobRecord | null = null,
  ): Promise<WorkerHandle> => {
    this.clearIdleTimer(key, job);
    let worker = this.input.stores.runtime.workerFor(key, job);
    if (worker && !worker.exited()) return worker;
    if (worker) this.input.stores.runtime.dropWorker(key, job);
    const botId = inbound?.botId ?? this.botIdOfJob({ key, inbound }) ?? "pi";
    const bot = this.adapter.bots?.[botId];
    const bin = bot?.agent ?? this.adapter.piBin;
    const kind = workerKindFromBin(bin);
    // Unified for every harness: DB has an id → resume with it; otherwise pass nothing and
    // let the agent create one, then recordHarnessSession writes it back.
    const resumeSessionId = job
      ? (job.agentSessionId ?? null)
      : (this.convs.get(key)?.agentSessionId ?? null);

    const created: WorkerHandle = this.workerFactoryFor(kind)({
      bin,
      session,
      cwd: this.config.cwd,
      env: this.workerRuntime.workerEnv(
        key,
        chain,
        botId,
        inbound,
        this.workerRuntime.rowIdentityFor(job, key),
      ),
      deps: { spawn: this.spawn, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) },
      idleMs: this.workerIdleMs,
      ...(resumeSessionId ? { resumeSessionId } : {}),
    });
    worker = created;
    this.input.stores.runtime.storeWorker(key, worker, job);
    this.input.stores.runtime.storeChild(key, worker, job);
    this.attachSessionDelivery(key, worker);
    const snapshot = await worker.state();
    // Every harness leaves its own handle here; afterwards only state answers "does this session have a harness session":
    // pi's id is set by relay (`--session-id <id ?? session>`); if pi reports back a different one, adopt it —
    // no more `switch_session` by path; the path is only for the watchdog reading jsonl.
    // With a db the handle must land on conversations / loop_rounds; changing only memory is lost after a restart.
    const reportedId = snapshot?.sessionId ?? null;
    if (
      reportedId &&
      this.workerRuntime.recordHarnessSession(key, reportedId, job ? String(job.id) : undefined)
    ) {
      if (kind === "pi") {
        this.appendLog({
          event: reportedId === resumeSessionId ? "pi-session" : "pi-session-adopted",
          key,
          requested: resumeSessionId,
          reported: reportedId,
        });
      } else {
        this.appendLog({
          event: "acp-session",
          key,
          sessionId: reportedId,
          resumed: Boolean(resumeSessionId),
          kind,
        });
      }
    }
    // sessionFile is observational (omp still reports it); resume no longer depends on it.
    if (snapshot?.sessionFile) {
      const entry = this.convs.get(key) ?? this.convs.ensure(key, { session: key });
      if (entry && entry.harnessSessionFile !== snapshot.sessionFile) {
        new Thread(entry).setSessionFile(snapshot.sessionFile);
        this.convs.save(entry);
        this.appendLog({
          event: kind === "omp" ? "omp-session" : "session-file",
          key,
          sessionFile: snapshot.sessionFile,
          resumed: Boolean(resumeSessionId),
          kind,
        });
      }
    }
    return worker;
  };
}
