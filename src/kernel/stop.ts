import { createJob, isFinished, kindOf } from "../domain/jobs/model.ts";
import { messageText, replyText } from "../domain/replies.ts";
import { roundFor } from "../infra/state/queries.ts";
import { isoAt } from "../domain/shared/time.ts";
import { SYSTEM_GROUP } from "./consts.ts";

const REAP_POLL_MS = 50;

export function createStop(rt: any) {
  const {
    state, mapGet, mapHas, children, notes, kill, probeAlive, appendLog, log, isoNow, now, flush, notices,
    persistJob, save, prompts, db, stallGraceMs, identifierLine, botIdOfJob, running, workers, adapter,
  } = rt;

  function terminationCode(job: any) {
    return kindOf(job) === "loop" ? "E5002" : "E5001";
  }

  function jobById(id: any) {
    return state.jobs?.[String(id ?? "")] ?? null;
  }

  async function finishStalled({ key, action, text }: any) {
    const activeId = state.convs[key]?.activeJob;
    const active = activeId ? state.jobs[activeId] : null;
    const runningNow = Boolean(active) && mapHas(children, key);
    if (!runningNow) {
      const dropped = rt.dropQueued(key);
      if (!dropped.length) {
        const target = active ?? rt.latestJobFor(key);
        appendLog({ event: "action", action, key, job: target?.id ?? null, note: "not-running" });
        if (target) await rt.replyToJob(target, rt.notRunningText());
        return false;
      }
      appendLog({ event: "action", action, key, job: dropped.join(","), note: "dequeued" });
      if (action !== "restart") {
        await rt.replyToJob(active ?? rt.latestJobFor(key), replyText("E1003", now()));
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
      outcome = await terminate(key, terminationCode(job), job) as string;
      job.updatedAt = isoNow();
      save();
      appendLog({ event: "action", action, key, job: job.id, outcome });
      if (action !== "restart") return true;
    } else {
      appendLog({ event: "action", action, key, job: null, outcome });
    }
    const base = rt.latestJobFor(key) ?? job;
    if (!base) return false;
    spawnSuccessor(base, key, text);
    return true;
  }

  function spawnSuccessor(base: any, key: any, text: any) {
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
    const next = createJob(state, inbound, isoNow) as any;
    next.auto = "stall-restart";
    const loop = kindOf(base) === "loop" ? rt.loopOfRound(base) : null;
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
    rt.drainInbox();
    return next;
  }

  async function cancelJob({ job: jobId }: any = {}) {
    const job = jobById(jobId);
    if (!job) return { rejected: "unknown" };
    if (job.status === "scheduled") return { rejected: "not-running", job: job.id };
    if (job.status === "queued") {
      state.inbox = state.inbox.filter((id: any) => id !== job.id);
      job.status = "cancelled";
      job.error = "cancelled";
      job.updatedAt = isoNow();
      await rt.clearProgress(job);
      persistJob(job);
      save();
      await rt.replyToJob(job, replyText("E1003", now()));
      return { job: job.id, outcome: "cancelled" };
    }
    if (isFinished(job)) return { rejected: "nothing-to-cancel", job: job.id };
    const ok = await finishStalled({ key: job.key, action: "cancel" });
    return ok ? { job: job.id, outcome: "cancelled" } : { rejected: "nothing-to-cancel", job: job.id };
  }

  async function restartJob({ job: jobId, text = "" }: any = {}) {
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

  function terminate(key: any, code: any, job: any, { graceMs = stallGraceMs }: any = {}) {
    const child = mapGet(children, key);
    if (!child) return Promise.resolve("absent");
    if (job?.id) notes.set(job.id, code);
    // Pooled session: cancel this slot only. Wait for its terminal; if it never comes,
    // kill the shared process only when no sibling turn is running.
    if (child.poolId) {
      return (async () => {
        try {
          await child.abort?.();
        } catch (error: any) {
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
      const finish = (result: any) => {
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

  function cancel(key: any) {
    if (!mapHas(children, key)) return false;
    const activeId = state.convs?.[key]?.activeJob;
    const job = activeId ? state.jobs[activeId] : rt.latestJobFor(key);
    terminate(key, terminationCode(job), job).catch((error: any) => log("warn", "cancel-stop", String(error?.message ?? error)));
    return true;
  }

  async function reapWorker(pid: any) {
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

  async function interrupt(job: any, { notice = true }: any = {}) {
    if (!job.noticeSent && rt.isScheduled(job)) {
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
          await adapter.reply(rt.sendContext(job), replyText(code, at));
        }
        job.code = code;
      } catch (error: any) {
        log("error", kindOf(job) === "loop" ? "round-terminated-notice" : "interrupt-reply", String(error?.message ?? error));
      }
      job.noticeSent = true;
    }
    await rt.clearProgress(job);
    rt.clearTurnWaiting(job);
    rt.clearSyntheticBuffer(job.key);
    if (job.ephemeral) {
      running.delete(job.id);
      mapGet(workers, job.key)?.setWakeBusy?.(false);
      const entry = state.convs[job.key];
      if (entry?.activeJob === job.id) entry.activeJob = null;
    }
    await rt.dropReceipts(job);
    job.status = rt.isScheduled(job) ? "cancelled" : "interrupted";
    job.error = rt.isScheduled(job) ? "interrupted" : job.error;
    job.lease = null;
    job.answer = undefined;
    job.progress = null;
    job.updatedAt = isoNow();
    persistJob(job);
    save();
    appendLog({ event: "interrupted", job: job.id, key: job.key });
  }

  return { terminationCode, jobById, finishStalled, spawnSuccessor, cancelJob, restartJob, terminate, cancel, reapWorker, interrupt };
}