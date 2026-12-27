import type { JobStore, RestartRepoOps } from "../contracts/runtime.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type { Log } from "../contracts/config.ts";
import type { Timers } from "../contracts/clock.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { messageText } from "../../domain/replies.ts";
import { RESTART_EXIT_CODE, RESTART_EXIT_DELAY_MS } from "../shared/limits.ts";
import { isoAt } from "../../domain/shared/time.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { parseAt } from "../../domain/shared/time.ts";

export interface RestartDeps {
  appendLog: (record: Record<string, unknown>) => void;
  exitProcess: (code: number) => void;
  timers: Timers;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  notices: NoticePort;
  now: () => number;
  restartOpts: Record<string, number>;
  restartRepo: RestartRepoOps;
}

export class RestartService {
  private readonly jobs: JobStore;
  private readonly restartRepo: RestartRepoOps;
  private readonly notices: NoticePort;
  private readonly log: Log;
  private readonly appendLog: (record: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly isoNow: () => string;
  private readonly exitProcess: (code: number) => void;
  private readonly restartOpts: Record<string, number>;
  private readonly timers: Timers;

  constructor(deps: RestartDeps) {
    this.jobs = deps.jobs;
    this.restartRepo = deps.restartRepo;
    this.notices = deps.notices;
    this.log = deps.log;
    this.appendLog = deps.appendLog;
    this.now = deps.now;
    this.isoNow = deps.isoNow;
    this.exitProcess = deps.exitProcess;
    this.restartOpts = deps.restartOpts;
    this.timers = deps.timers;
    this.busyCounts = this.busyCounts.bind(this);
    this.finishedSince = this.finishedSince.bind(this);
    this.noticeRestart = this.noticeRestart.bind(this);
    this.requestRestart = this.requestRestart.bind(this);
    this.cancelRestart = this.cancelRestart.bind(this);
    this.checkRestart = this.checkRestart.bind(this);
    this.closeRestartSlot = this.closeRestartSlot.bind(this);
  }

  busyCounts() {
    let running = 0;
    let queued = 0;
    let fresh = 0;
    for (const job of this.jobs.list()) {
      if (!job) continue;
      if (job.status === "running") running += 1;
      else if (job.status === "queued") queued += 1;
      else if (isFinished(job)) {
        const at = parseAt(job.updatedAt);
        if (at != null && this.now() - at < this.restartOpts.settleMs) fresh += 1;
      }
    }
    return { running, queued, fresh, active: running + queued };
  }

  finishedSince(requestedAt: unknown): number {
    const since = parseAt(String(requestedAt ?? ""));
    if (since == null) return 0;
    return this.jobs
      .list()
      .filter(
        (job) =>
          job && isFinished(job) && (parseAt(job.updatedAt) ?? Number.NEGATIVE_INFINITY) >= since,
      ).length;
  }

  async noticeRestart(
    code: string,
    event: string,
    fields: Record<string, unknown> = {},
  ): Promise<void> {
    this.appendLog({ event, ...fields });
    try {
      const at = this.now();
      await this.notices.emit({ head: messageText(code, at), group: SYSTEM_GROUP, at });
    } catch (error) {
      this.log("warn", "restart-notice", errorMessage(error));
    }
  }

  requestRestart({
    waitMs = this.restartOpts.waitMs,
    reason = "",
    by = "",
  }: { waitMs?: number; reason?: string; by?: string } = {}) {
    const previous = this.restartRepo.get();
    const seq = Number(previous?.seq ?? 0) + 1;
    const at = this.now();
    const asked = Number(waitMs);
    const wait = Number.isFinite(asked) && asked > 0 ? asked : 0;
    const deadlineAt = wait > 0 ? isoAt(at + wait) : null;
    this.restartRepo.set({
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
    const busy = this.busyCounts();
    const replaced = previous?.seq ?? null;
    this.appendLog({
      event: "restart-request",
      request: seq,
      replaced,
      waitMs: wait,
      active: busy.active,
      queued: busy.queued,
      deadlineAt,
    });
    return {
      request: seq,
      status: "pending",
      active: busy.active,
      queued: busy.queued,
      superseded: replaced,
      deadlineAt,
    };
  }

  cancelRestart({ by = "" }: { by?: string } = {}) {
    const req = this.restartRepo.get();
    if (!req) return { rejected: "nothing-pending" };
    if (req.status === "stopping") return { rejected: "already-stopping" };
    if (req.status !== "pending") return { rejected: "nothing-pending" };
    req.status = "cancelled";
    req.cancelledAt = this.isoNow();
    req.cancelledBy = String(by ?? "");
    this.restartRepo.save(req);
    this.appendLog({ event: "restart-cancel", request: req.seq, by: String(by ?? "") });
    return { request: req.seq, outcome: "cancelled" };
  }

  async checkRestart() {
    const req = this.restartRepo.get();
    if (!req || req.status !== "pending") return null;
    const at = this.now();
    const deadline = parseAt(req.deadlineAt);
    if (deadline != null && at >= deadline) {
      req.status = "expired";
      req.waitedMs = at - (parseAt(req.requestedAt) ?? Number.NaN);
      this.restartRepo.save(req);
      await this.noticeRestart("E6001", "restart-expired", {
        request: req.seq,
        waitedMs: req.waitedMs,
      });
      return "expired";
    }
    const busy = this.busyCounts();
    if (busy.active > 0 || busy.fresh > 0) return null;
    req.status = "stopping";
    req.startedAt = isoAt(at);
    req.waitedMs = at - (parseAt(req.requestedAt) ?? Number.NaN);
    req.finishedJobs = this.finishedSince(req.requestedAt);
    this.restartRepo.save(req);
    this.appendLog({
      event: "restart-stopping",
      request: req.seq,
      waitedMs: req.waitedMs,
      finished: req.finishedJobs,
    });
    this.timers
      .setTimeout(() => {
        this.appendLog({ event: "restart-exit", request: req.seq });
        this.exitProcess(RESTART_EXIT_CODE);
      }, RESTART_EXIT_DELAY_MS)
      .unref?.();
    return "stopping";
  }

  async closeRestartSlot() {
    const req = this.restartRepo.get();
    if (!req || req.status !== "stopping") return null;
    req.status = "done";
    req.completedAt = this.isoNow();
    this.restartRepo.save(req);
    const waitedMs = Number(req.waitedMs ?? 0);
    const finished = Number(req.finishedJobs ?? 0);
    this.appendLog({ event: "restart-done", request: req.seq, waitedMs, finished });
    const at = this.now();
    const parts = [
      `request ${req.seq}`,
      `waited ${Math.round(waitedMs / 1000)}s`,
      `finished ${finished}`,
    ];
    if (String(req.reason ?? "").trim()) parts.push(`reason ${String(req.reason).trim()}`);
    try {
      await this.notices.emit({
        head: messageText("N1002", at),
        text: parts.join(" · "),
        group: SYSTEM_GROUP,
        at,
      });
    } catch (error) {
      this.log("warn", "restart-done-notice", errorMessage(error));
    }
    return req;
  }
}
