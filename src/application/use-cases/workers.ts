import type { ApplicationServices } from "../contracts/services.ts";
import type { AppendLog, BoolCallback, ConversationStore, IsoNow, JobStore, KeyBusy, JobCallback, JobDelivery, JobVoidCallback, LatestJobLookup, LoopStore, MapOps, MetaStore, NoticeRepositoryPort, Now, PoolRegistry, RunningSet, RuntimeMap, SeenStore, WorkerRegistry, LooseRecord, RuntimeCallback } from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { isPoolableKind, workerKindFromBin } from "../contracts/workers.ts";
import { INTERACTION_REQUEST } from "../contracts/workers.ts";
import type { JobInboundInput } from "../../domain/jobs/types.ts";
import { createJob, isFinished } from "../../domain/jobs/model.ts";
import { NARRATION_MIN_CHARS } from "../../application/shared/limits.ts";

export interface WorkersDeps {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  children: WorkerRegistry;
  config: RelayConfig;
  convs: ConversationStore;
  db: unknown;
  deps: Record<string, any>;
  drainInbox: () => void;
  idleTimers: RuntimeMap;
  instanceId: string;
  isAnswerSegment: RuntimeCallback;
  isoNow: () => string;
  jobs: JobStore;
  keyIsBusy: KeyBusy;
  lastDeliveredText: RuntimeMap;
  log: Log;
  mapDelete: MapOps["mapDelete"];
  mapGet: MapOps["mapGet"];
  mapSet: MapOps["mapSet"];
  now: () => number;
  poolByKey: PoolRegistry;
  poolOpts: Record<string, unknown>;
  pools: PoolRegistry;
  probe: RuntimeCallback;
  releaseWaiter: RuntimeCallback;
  running: RunningSet;
  sendAnswerSegment: RuntimeCallback;
  services: ApplicationServices;
  sessionDelivery: RuntimeMap;
  sessionJobHandlers: RuntimeMap;
  spawn: RuntimeCallback;
  syntheticBuffers: RuntimeMap;
  syntheticSettleMs: number;
  timings: Record<string, number>;
  workerIdleMs: number;
  workers: WorkerRegistry;
}

export function createWorkers(input: WorkersDeps) {
  const { drainInbox, isAnswerSegment, keyIsBusy, probe, releaseWaiter, sendAnswerSegment } = input;
  const {
    services, adapter, config, deps, now, spawn, log, timings, db,
    workers, pools, poolByKey, idleTimers, children, sessionDelivery, sessionJobHandlers,
    syntheticBuffers, lastDeliveredText, running, mapGet, mapSet, mapDelete,
    workerIdleMs, syntheticSettleMs, isoNow, appendLog, botIdOfJob, instanceId, poolOpts, jobs, convs,
  } = input;

  function clearIdleTimer(key: any, job: any = null) {
    const timer = mapGet(idleTimers, key, job);
    if (timer) clearTimeout(timer);
    mapDelete(idleTimers, key, job);
  }

  function clearSyntheticBuffer(key: any) {
    const buf = syntheticBuffers.get(key);
    if (buf?.timer) clearTimeout(buf.timer);
    syntheticBuffers.delete(key);
  }

  function attachSessionDelivery(key: any, worker: any) {
    // One durable consumer per key. A pooled session gets a fresh facade on every acquire,
    // so drop the previous listener instead of stacking stale ones.
    const previous = sessionDelivery.get(key);
    if (previous?.worker === worker) return;
    previous?.off?.();
    const off = worker.onEvent((record: any) => {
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
      void handleSessionOrphanEvent(key, record).catch((error: any) => log("warn", "session-orphan", String(error?.message ?? error)));
    });
    sessionDelivery.set(key, { worker, off });
  }

  function rememberDeliveryCtx(key: any, inbound: any) {
    const entry = convs.get(key);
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

  function deliveryInboundFor(key: any): JobInboundInput & { key: string } {
    const entry = convs.get(key);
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

  function assistantTextOf(record: any) {
    const content = Array.isArray(record?.message?.content) ? record.message.content : [];
    return content
      .filter((part: any) => part && part.type === "text")
      .map((part: any) => part.text)
      .join("");
  }

  function syntheticJobFor(key: any) {
    const buf = syntheticBuffers.get(key);
    const job = buf?.jobId ? jobs.get(buf.jobId) : null;
    return job && !isFinished(job) ? job : null;
  }

  /**
   * An auto-wake turn opens an ephemeral conversation job on its first assistant text frame.
   * Owning the conversation activeJob is what serialises the next user message behind it
   * (drainInbox refuses a busy key) and keeps the idle clock from closing the session.
   */
  function openSyntheticJob(key: any) {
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
    }) as any;
    const job = jobs.add(created);
    const entry = convs.get(key) ?? convs.ensure(key, { session: key, rootText: inbound.rootText ?? "" });
    if (entry) entry.activeJob = job.id;
    running.add(job.id);
    const buf = syntheticBuffers.get(key);
    if (buf) buf.deadline = buf.deadline ?? now() + timings.roundMaxMs;
    mapGet(workers, key)?.setWakeBusy?.(true);
    appendLog({ event: "synthetic-open", job: job.id, key });
    return job;
  }

  async function finishSyntheticJob(key: any) {
    const buf = syntheticBuffers.get(key);
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    syntheticBuffers.delete(key);
    const job = buf.jobId ? jobs.get(buf.jobId) : null;
    if (!job) return;
    const entry = convs.get(key);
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
    } catch (error: any) {
      job.status = "failed";
      job.error = String(error?.message ?? error);
      appendLog({ event: "synthetic-failed", job: job.id, key, error: job.error });
    } finally {
      running.delete(job.id);
      mapGet(workers, key)?.setWakeBusy?.(false);
      if (entry?.activeJob === job.id) entry.activeJob = null;
      job.updatedAt = isoNow();
      job.elapsedMs = now() - (job.startedAt ?? now());
      appendLog({ event: "synthetic-close", job: job.id, key, status: job.status });
      scheduleIdleClose(key);
      drainInbox();
    }
  }

  function armSyntheticSettle(key: any) {
    const buf = syntheticBuffers.get(key);
    if (!buf || !buf.jobId) return;
    if (buf.timer) clearTimeout(buf.timer);
    // An open tool pauses the silence timer, but roundMaxMs is a hard cap: an agent that
    // never sends a terminal must not hold the conversation activeJob forever.
    const deadline = buf.deadline ?? now() + timings.roundMaxMs;
    buf.deadline = deadline;
    const delay = buf.openTool ? Math.max(1, deadline - now()) : syntheticSettleMs;
    buf.timer = setTimeout(() => {
      if (buf.openTool && now() < deadline) {
        armSyntheticSettle(key);
        return;
      }
      void finishSyntheticJob(key).catch((error: any) => log("warn", "synthetic-settle", String(error?.message ?? error)));
    }, delay);
    buf.timer.unref?.();
  }

  function markSyntheticTool(key: any, open: any) {
    const buf = syntheticBuffers.get(key);
    if (!buf) return; // no wake turn in flight yet
    buf.openTool = Boolean(open);
    syntheticBuffers.set(key, buf);
    if (buf.jobId) armSyntheticSettle(key);
  }

  async function handleSessionOrphanEvent(key: any, record: any) {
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

  function scheduleIdleClose(key: any) {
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
        worker.close().catch((error: any) => log("warn", "idle-close", String(error?.message ?? error)));
      }
      sessionDelivery.get(key)?.off?.();
      sessionDelivery.delete(key);
      sessionJobHandlers.delete(key);
      clearSyntheticBuffer(key);
    }, workerIdleMs);
    timer.unref?.();
    mapSet(idleTimers, key, timer);
  }

  function workerFactoryFor(kind: any) {
    if (deps.workerFactory) return deps.workerFactory;
    if (typeof deps.workerFactoryForKind === "function") return deps.workerFactoryForKind({ kind });
    throw new Error(`worker factory not configured: ${kind}`);
  }

  function poolFactoryFor(kind: any) {
    if (typeof deps.poolFactoryForKind === "function") return deps.poolFactoryForKind({ kind });
    throw new Error(`pool factory not configured: ${kind}`);
  }

  function sweepPoolAge() {
    for (const [poolId, pool] of [...pools.entries()]) {
      if (pool.slots.size === 0) {
        pool.close().catch((error: any) => log("warn", "pool-close", String(error?.message ?? error)));
        pools.delete(poolId);
        continue;
      }
      if (now() - pool.openedAt > pool.maxAgeMs && !pool.busy()) {
        pools.delete(poolId);
        appendLog({ event: "pool-recycle", poolId, slots: pool.slots.size });
        pool.recycle().catch((error: any) => log("warn", "pool-recycle", String(error?.message ?? error)));
      }
    }
  }

  function findPoolWithSlot(kind: any, bin: any) {
    for (const pool of pools.values()) {
      // Same kind is not enough: two bots may run the same harness from different binaries.
      if (pool.kind !== kind || pool.bin !== bin) continue;
      if (pool.exited()) continue;
      if (pool.slots.size < pool.maxSessions) return pool;
    }
    return null;
  }

  /** The current round's row identity in the db: for the child process schedule, no longer injecting AGENT_RELAY_KEY. */
  function rowIdentityFor(job: any, key: any) {
    if (!db) return {};
    if (job?.targetRoundId != null) return { loopRoundId: Number(job.targetRoundId) };
    if (job?.loop) {
      const round = services.roundFor(db, job.loop.id, job.loop.round);
      if (round?.id != null) return { loopRoundId: Number(round.id) };
    }
    let conversationId = services.conversationIdForKey(db, key ?? job?.key);
    if (!conversationId && job) {
      conversationId = services.rememberConversation(db, job, { origin: job.noticeId ? "notice" : "user" })?.conversationId ?? null;
    }
    return conversationId != null ? { conversationId: Number(conversationId) } : {};
  }

  /**
   * The session handle the harness reports back: the row is the source of truth.
   * With a db it lands on conversations.agent_session_id or loop_rounds.agent_session_id;
   * changing only memory would be lost on a restart.
   * Returns whether the handle changed (decides whether to log acp-session / pi-session).
   */
  function recordHarnessSession(key: any, sessionId: any) {
    if (!sessionId) return false;
    const entry = convs.get(key) ?? convs.ensure(key, { session: key });
    if (entry) {
      const changed = entry.harnessSessionId !== sessionId;
      if (changed) entry.harnessSessionId = sessionId;
      return changed;
    }
    const conversationId = services.conversationIdForKey(db, key);
    if (conversationId) {
      const currentSession = services.agentSessionIdForConversation(db, conversationId);
      const changed = currentSession !== sessionId;
      if (changed) services.setAgentSession(db, conversationId, sessionId);
      return changed;
    }
    const parsed = services.parseRoundKey(key);
    const round = parsed ? services.roundFor(db, parsed.loopId, parsed.round) : null;
    if (round) {
      const changed = round.agent_session_id !== sessionId;
      if (changed) services.setRoundAgentSession(db, round.id, sessionId);
      return changed;
    }
    return false;
  }

  function workerEnv(key: any, chain: any, botId: any, inbound: any, identity: any = {}) {
    const inherited = services.workerEnvWithShim(config.configDir);
    const env: Record<string, string> = {
      ...inherited,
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

  async function acquirePooledSession(key: any, session: any, chain: any, inbound: any, kind: any, bin: any, resumeSessionId: any, job: any = null) {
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

  async function acquireWorker(key: any, session: any, chain: any, inbound: any = null, job: any = null) {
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
    if (snapshot?.sessionFile) {
      const entry = convs.get(key) ?? convs.ensure(key, { session: key });
      if (entry && entry.harnessSessionFile !== snapshot.sessionFile) {
        entry.harnessSessionFile = snapshot.sessionFile;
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
    clearIdleTimer, clearSyntheticBuffer, attachSessionDelivery, rememberDeliveryCtx,
    deliveryInboundFor, assistantTextOf, syntheticJobFor, openSyntheticJob, finishSyntheticJob,
    armSyntheticSettle, markSyntheticTool, handleSessionOrphanEvent, scheduleIdleClose,
    workerFactoryFor, poolFactoryFor, sweepPoolAge, findPoolWithSlot, rowIdentityFor,
    recordHarnessSession, workerEnv, acquirePooledSession, acquireWorker,
  };
}