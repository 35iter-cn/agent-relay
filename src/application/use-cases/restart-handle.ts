import type { AppendLog, BoolCallback, ConversationStore, IsoNow, JobStore, KeyBusy, JobCallback, JobDelivery, JobVoidCallback, LatestJobLookup, LoopStore, MapOps, MetaStore, NoticeRepositoryPort, Now, PoolRegistry, RunningSet, RuntimeMap, SeenStore, WorkerRegistry, DeliveryOps, RestartOps, ScheduleOps, StopOps, TurnOps, RestartRepoOps} from "../contracts/runtime.ts";
import type { NoticeService } from "./notice-emit.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { messageText } from "../../domain/replies.ts";
import { RESTART_EXIT_CODE, RESTART_EXIT_DELAY_MS } from "../../application/shared/limits.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export interface RestartDeps {
  appendLog: (record: Record<string, unknown>) => void;
  exitProcess: (code: number) => void;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  notices: NoticeService;
  now: () => number;
  restartOpts: Record<string, number>;
  restartRepo: RestartRepoOps;
}

export function createRestart(deps: RestartDeps) {
  const { jobs, restartRepo, notices, log, appendLog, now, isoNow, exitProcess, restartOpts } = deps;

  function busyCounts() {
    let running = 0;
    let queued = 0;
    let fresh = 0;
    for (const job of jobs.list()) {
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

  function finishedSince(requestedAt: unknown): number {
    const since = Date.parse(String(requestedAt ?? ""));
    if (!Number.isFinite(since)) return 0;
    return jobs.list().filter((job) => job && isFinished(job) && Date.parse(job.updatedAt ?? "") >= since).length;
  }

  async function noticeRestart(code: string, event: string, fields: Record<string, unknown> = {}): Promise<void> {
    appendLog({ event, ...fields });
    try {
      const at = now();
      await notices.emit({ head: messageText(code, at), group: SYSTEM_GROUP, at });
    } catch (error) {
      log("warn", "restart-notice", errorMessage(error));
    }
  }

  // A restart is a request the platform records, not a shell command: the daemon
  // knows when its own rounds are done, and the new instance closes the loop.
  // One slot, seq always grows: a newer request replaces the older one outright.
  function requestRestart({ waitMs = restartOpts.waitMs, reason = "", by = "" }: { waitMs?: number; reason?: string; by?: string } = {}) {
    const previous = restartRepo.get();
    const seq = Number(previous?.seq ?? 0) + 1;
    const at = now();
    const asked = Number(waitMs);
    const wait = Number.isFinite(asked) && asked > 0 ? asked : 0;
    const deadlineAt = wait > 0 ? isoAt(at + wait) : null;
    restartRepo.set({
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
    });
    const busy = busyCounts();
    const replaced = previous?.seq ?? null;
    appendLog({ event: "restart-request", request: seq, replaced, waitMs: wait, active: busy.active, queued: busy.queued, deadlineAt });
    return { request: seq, status: "pending", active: busy.active, queued: busy.queued, superseded: replaced, deadlineAt };
  }

  function cancelRestart({ by = "" }: { by?: string } = {}) {
    const req = restartRepo.get();
    if (!req) return { rejected: "nothing-pending" };
    if (req.status === "stopping") return { rejected: "already-stopping" };
    if (req.status !== "pending") return { rejected: "nothing-pending" };
    req.status = "cancelled";
    req.cancelledAt = isoNow();
    req.cancelledBy = String(by ?? "");
    appendLog({ event: "restart-cancel", request: req.seq, by: String(by ?? "") });
    return { request: req.seq, outcome: "cancelled" };
  }

  async function checkRestart() {
    const req = restartRepo.get();
    if (!req || req.status !== "pending") return null;
    const at = now();
    if (req.deadlineAt && at >= Date.parse(req.deadlineAt)) {
      req.status = "expired";
      req.waitedMs = at - Date.parse(req.requestedAt);
      await noticeRestart("E6001", "restart-expired", {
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
    appendLog({ event: "restart-stopping", request: req.seq, waitedMs: req.waitedMs, finished: req.finishedJobs });
    // 75 is the one cross-platform contract: systemd's Restart=always, launchd's
    // KeepAlive and the Windows task's wrapper loop all pull the daemon back up.
    // Without a supervisor nobody does — that is what `up` is for.
    setTimeout(() => {
      appendLog({ event: "restart-exit", request: req.seq });
      exitProcess(RESTART_EXIT_CODE);
    }, RESTART_EXIT_DELAY_MS).unref();
    return "stopping";
  }

  // A restart that was asked for and never denied ends here, on the next start — even
  // when no boot notice is posted (the boot id survives a service restart, so N1001
  // only fires after a reboot; the slot must close either way, and N1002 is the
  // success receipt for a requested restart).
  async function closeRestartSlot() {
    const req = restartRepo.get();
    if (!req || req.status !== "stopping") return null;
    req.status = "done";
    req.completedAt = isoNow();
    const waitedMs = Number(req.waitedMs ?? 0);
    const finished = Number(req.finishedJobs ?? 0);
    appendLog({ event: "restart-done", request: req.seq, waitedMs, finished });
    const at = now();
    const parts = [`request ${req.seq}`, `waited ${Math.round(waitedMs / 1000)}s`, `finished ${finished}`];
    if (String(req.reason ?? "").trim()) parts.push(`reason ${String(req.reason).trim()}`);
    try {
      await notices.emit({ head: messageText("N1002", at), text: parts.join(" · "), group: SYSTEM_GROUP, at });
    } catch (error) {
      log("warn", "restart-done-notice", errorMessage(error));
    }
    return req;
  }

  return { busyCounts, finishedSince, noticeRestart, requestRestart, cancelRestart, checkRestart, closeRestartSlot };
}