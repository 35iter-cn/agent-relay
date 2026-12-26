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
import { NARRATION_MIN_CHARS } from "../shared/limits.ts";

export type { WorkersDeps } from "../contracts/workers-deps.ts";
import type { WorkersDeps } from "../contracts/workers-deps.ts";
import { createWorkerIdle } from "./worker-idle.ts";
import { createWorkerDelivery } from "./worker-delivery.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

function createWorkersImpl(input: WorkersDeps) {
  const { drainInbox, isAnswerSegment, keyIsBusy, sendAnswerSegment } = input;
  const {
    adapter,
    config,
    deps,
    now,
    spawn,
    log,
    timings,
    workers,
    children,
    syntheticBuffers,
    lastDeliveredText,
    running,
    mapGet,
    mapSet,
    mapDelete,
    workerIdleMs,
    syntheticSettleMs,
    isoNow,
    appendLog,
    botIdOfJob,
    instanceId,
    jobs,
    convs,
  } = input;

  const { attachSessionDelivery, rememberDeliveryCtx, deliveryInboundFor, assistantTextOf } =
    createWorkerDelivery(input, { handleSessionOrphanEvent });

  function syntheticJobFor(key: string): JobRecord | null {
    const buf = syntheticBuffers.get(key);
    const job = buf?.jobId ? jobs.get(buf.jobId) : null;
    return job && !isFinished(job) ? job : null;
  }

  /**
   * An auto-wake turn opens an ephemeral conversation job on its first assistant text frame.
   * Owning the conversation activeJob is what serialises the next user message behind it
   * (drainInbox refuses a busy key) and keeps the idle clock from closing the session.
   */
  function openSyntheticJob(key: string): JobRecord | null {
    const existing = syntheticJobFor(key);
    if (existing) return existing;
    if (keyIsBusy(key)) return null;
    const inbound = deliveryInboundFor(key);
    const worker = mapGet(workers, key);
    const created = jobs.build(inbound, isoNow, {
      ephemeral: true,
      status: "running",
      instanceId,
      lease: {
        pid: worker?.pid ?? null,
        startTicks: null,
        startedAt: now(),
        poolId: worker?.poolId ?? null,
        sessionId: worker?.acpSessionId ?? null,
        instanceId,
      },
      startedAt: now(),
      updatedAt: isoNow(),
    });
    const job = jobs.add(created);
    const entry =
      convs.get(key) ?? convs.ensure(key, { session: key, rootText: inbound.rootText ?? "" });
    if (entry) entry.activeJob = job.id;
    running.add(job.id);
    const buf = syntheticBuffers.get(key);
    if (buf) buf.deadline = buf.deadline ?? now() + timings.syntheticToolMaxMs;
    mapGet(workers, key)?.setWakeBusy?.(true);
    appendLog({ event: "synthetic-open", job: job.id, key });
    return job;
  }

  async function finishSyntheticJob(key: string): Promise<void> {
    const buf = syntheticBuffers.get(key);
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    syntheticBuffers.delete(key);
    const job = buf.jobId ? jobs.get(buf.jobId) : null;
    if (!job) return;
    const entry = convs.get(key);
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
      job.error = errorMessage(error);
      appendLog({ event: "synthetic-failed", job: job.id, key, error: job.error });
    } finally {
      running.delete(job.id);
      mapGet(workers, key)?.setWakeBusy?.(false);
      if (entry?.activeJob === job.id) {
        entry.activeJob = null;
        convs.save(entry);
      }
      job.updatedAt = isoNow();
      jobs.save(job);
      job.elapsedMs = now() - (job.startedAt ?? now());
      appendLog({ event: "synthetic-close", job: job.id, key, status: job.status });
      scheduleIdleClose(key);
      drainInbox();
    }
  }

  function armSyntheticSettle(key: string): void {
    const buf = syntheticBuffers.get(key);
    if (!buf || !buf.jobId) return;
    if (buf.timer) clearTimeout(buf.timer);
    // An open tool pauses the silence timer, but syntheticToolMaxMs is a hard cap: an agent that
    // never sends a terminal must not hold the conversation activeJob forever.
    const deadline = buf.deadline ?? now() + timings.syntheticToolMaxMs;
    buf.deadline = deadline;
    const delay = buf.openTool ? Math.max(1, deadline - now()) : syntheticSettleMs;
    buf.timer = setTimeout(() => {
      if (buf.openTool && now() < deadline) {
        armSyntheticSettle(key);
        return;
      }
      void finishSyntheticJob(key).catch((error) =>
        log("warn", "synthetic-settle", errorMessage(error)),
      );
    }, delay);
    buf.timer.unref?.();
  }

  function markSyntheticTool(key: string, open: boolean): void {
    const buf = syntheticBuffers.get(key);
    if (!buf) return; // no wake turn in flight yet
    buf.openTool = Boolean(open);
    syntheticBuffers.set(key, buf);
    if (buf.jobId) armSyntheticSettle(key);
  }

  async function handleSessionOrphanEvent(key: string, record: InteractionRecord): Promise<void> {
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
      const status = String(
        record.tool?.status ?? record.tool?.toolCall?.status ?? "",
      ).toLowerCase();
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
          buf.run = buf.run ?? {
            text: "",
            stopReason: null,
            segments: [],
            undelivered: [],
            sending: Promise.resolve(),
            index: 0,
          };
          syntheticBuffers.set(key, buf);
          const run = buf.run;
          run.index += 1;
          const segment: DeliverySegment = { index: run.index, text: body, stopReason: reason };
          appendLog({
            event: "answer-segment",
            job: job.id,
            key,
            index: segment.index,
            chars: body.length,
            stopReason: reason,
          });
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

  function workerFactoryFor(kind: string): WorkerFactory {
    if (deps.workerFactory) return deps.workerFactory;
    if (typeof deps.workerFactoryForKind === "function") return deps.workerFactoryForKind({ kind });
    throw new Error(`worker factory not configured: ${kind}`);
  }

  const workerRuntime = input.workerRuntime;
  const { clearIdleTimer, clearSyntheticBuffer, scheduleIdleClose } = createWorkerIdle(input);

  async function acquireWorker(
    key: string,
    session: string,
    chain: number,
    inbound: TurnInbound | JobInboundRecord | null = null,
    job: JobRecord | null = null,
  ): Promise<WorkerHandle> {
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
    const resumeSessionId = convs.get(key)?.harnessSessionId ?? null;

    const created: WorkerHandle = workerFactoryFor(kind)({
      bin,
      session,
      cwd: config.cwd,
      env: workerRuntime.workerEnv(
        key,
        chain,
        botId,
        inbound,
        workerRuntime.rowIdentityFor(job, key),
      ),
      log,
      deps: { spawn, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
      idleMs: workerIdleMs,
      ...(resumeSessionId ? { resumeSessionId } : {}),
    });
    worker = created;
    mapSet(workers, key, worker, job);
    mapSet(children, key, worker, job);
    attachSessionDelivery(key, worker);
    const snapshot = await worker.state();
    // Every harness leaves its own handle here; afterwards only state answers "does this session have a harness session":
    // pi's id is set by relay (`--session-id <id ?? session>`); if pi reports back a different one, adopt it —
    // no more `switch_session` by path; the path is only for the watchdog reading jsonl.
    // With a db the handle must land on conversations / loop_rounds; changing only memory is lost after a restart.
    const reportedId = snapshot?.sessionId ?? null;
    if (reportedId && workerRuntime.recordHarnessSession(key, reportedId)) {
      if (kind === "pi") {
        appendLog({
          event: reportedId === resumeSessionId ? "pi-session" : "pi-session-adopted",
          key,
          requested: resumeSessionId,
          reported: reportedId,
        });
      } else {
        appendLog({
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
      const entry = convs.get(key) ?? convs.ensure(key, { session: key });
      if (entry && entry.harnessSessionFile !== snapshot.sessionFile) {
        entry.harnessSessionFile = snapshot.sessionFile;
        convs.save(entry);
        appendLog({
          event: kind === "omp" ? "omp-session" : "session-file",
          key,
          sessionFile: snapshot.sessionFile,
          resumed: Boolean(resumeSessionId),
          kind,
        });
      }
    }
    return worker;
  }

  return {
    clearIdleTimer,
    clearSyntheticBuffer,
    attachSessionDelivery,
    rememberDeliveryCtx,
    deliveryInboundFor,
    assistantTextOf,
    syntheticJobFor,
    openSyntheticJob,
    finishSyntheticJob,
    armSyntheticSettle,
    markSyntheticTool,
    handleSessionOrphanEvent,
    scheduleIdleClose,
    workerFactoryFor,
    rowIdentityFor: (...args: Parameters<WorkersDeps["workerRuntime"]["rowIdentityFor"]>) =>
      workerRuntime.rowIdentityFor(...args),
    recordHarnessSession: (
      ...args: Parameters<WorkersDeps["workerRuntime"]["recordHarnessSession"]>
    ) => workerRuntime.recordHarnessSession(...args),
    workerEnv: (...args: Parameters<WorkersDeps["workerRuntime"]["workerEnv"]>) =>
      workerRuntime.workerEnv(...args),
    acquireWorker,
  };
}

export class WorkersRuntime {
  private readonly impl: ReturnType<typeof createWorkersImpl>;
  constructor(deps: WorkersDeps) {
    this.impl = createWorkersImpl(deps);
  }
  clearIdleTimer = (...args: Parameters<ReturnType<typeof createWorkersImpl>["clearIdleTimer"]>) =>
    this.impl.clearIdleTimer(...args);
  clearSyntheticBuffer = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["clearSyntheticBuffer"]>
  ) => this.impl.clearSyntheticBuffer(...args);
  attachSessionDelivery = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["attachSessionDelivery"]>
  ) => this.impl.attachSessionDelivery(...args);
  rememberDeliveryCtx = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["rememberDeliveryCtx"]>
  ) => this.impl.rememberDeliveryCtx(...args);
  deliveryInboundFor = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["deliveryInboundFor"]>
  ) => this.impl.deliveryInboundFor(...args);
  assistantTextOf = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["assistantTextOf"]>
  ) => this.impl.assistantTextOf(...args);
  syntheticJobFor = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["syntheticJobFor"]>
  ) => this.impl.syntheticJobFor(...args);
  openSyntheticJob = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["openSyntheticJob"]>
  ) => this.impl.openSyntheticJob(...args);
  finishSyntheticJob = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["finishSyntheticJob"]>
  ) => this.impl.finishSyntheticJob(...args);
  armSyntheticSettle = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["armSyntheticSettle"]>
  ) => this.impl.armSyntheticSettle(...args);
  markSyntheticTool = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["markSyntheticTool"]>
  ) => this.impl.markSyntheticTool(...args);
  handleSessionOrphanEvent = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["handleSessionOrphanEvent"]>
  ) => this.impl.handleSessionOrphanEvent(...args);
  scheduleIdleClose = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["scheduleIdleClose"]>
  ) => this.impl.scheduleIdleClose(...args);
  workerFactoryFor = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["workerFactoryFor"]>
  ) => this.impl.workerFactoryFor(...args);
  rowIdentityFor = (...args: Parameters<ReturnType<typeof createWorkersImpl>["rowIdentityFor"]>) =>
    this.impl.rowIdentityFor(...args);
  recordHarnessSession = (
    ...args: Parameters<ReturnType<typeof createWorkersImpl>["recordHarnessSession"]>
  ) => this.impl.recordHarnessSession(...args);
  workerEnv = (...args: Parameters<ReturnType<typeof createWorkersImpl>["workerEnv"]>) =>
    this.impl.workerEnv(...args);
  acquireWorker = (...args: Parameters<ReturnType<typeof createWorkersImpl>["acquireWorker"]>) =>
    this.impl.acquireWorker(...args);
}
