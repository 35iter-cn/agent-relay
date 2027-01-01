import type { SqliteDb } from "../storage.ts";
import type { Timers } from "../shared/clock.ts";
import { log } from "../shared/log.ts";
import { errorMessage } from "../shared/errors.ts";
import { messageText } from "../notices/replies.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { AUTO_UPGRADE_BY, parseUpgradeReason } from "./version.ts";
import { RESTART_EXIT_CODE, RESTART_EXIT_DELAY_MS } from "../shared/limits.ts";
import type { TurnCatalog } from "../turns/catalog.ts";

export interface RestartRecord {
  seq: number;
  status: string;
  requestedAt: number;
  reason: string;
  waitMs: number;
  deadlineAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
  waitedMs: number;
  finishedJobs: number;
  error: string | null;
  by: string;
  cancelledAt: number | null;
  cancelledBy: string | null;
}

function num(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export class RestartStore {
  constructor(private readonly db: SqliteDb) {}

  get(): RestartRecord | null {
    const row = this.db.query("SELECT * FROM restart WHERE id = 1").get();
    if (!row) return null;
    return {
      seq: Number(row.seq ?? 0),
      status: String(row.status ?? "pending"),
      requestedAt: Number(row.requested_at ?? 0),
      reason: String(row.reason ?? ""),
      waitMs: Number(row.wait_ms ?? 0),
      deadlineAt: num(row.deadline_at),
      startedAt: num(row.started_at),
      completedAt: num(row.completed_at),
      waitedMs: Number(row.waited_ms ?? 0),
      finishedJobs: Number(row.finished_jobs ?? 0),
      error: row.error == null ? null : String(row.error),
      by: String(row.by ?? ""),
      cancelledAt: num(row.cancelled_at),
      cancelledBy: row.cancelled_by == null ? null : String(row.cancelled_by),
    };
  }

  save(record: RestartRecord): void {
    this.db
      .query(
        `INSERT INTO restart (
          id, seq, status, requested_at, reason, deadline_at, waited_ms, finished_jobs, error,
          by, wait_ms, started_at, completed_at, cancelled_at, cancelled_by
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          seq = excluded.seq, status = excluded.status, requested_at = excluded.requested_at,
          reason = excluded.reason, deadline_at = excluded.deadline_at,
          waited_ms = excluded.waited_ms, finished_jobs = excluded.finished_jobs,
          error = excluded.error, by = excluded.by, wait_ms = excluded.wait_ms,
          started_at = excluded.started_at, completed_at = excluded.completed_at,
          cancelled_at = excluded.cancelled_at, cancelled_by = excluded.cancelled_by`,
      )
      .run(
        record.seq,
        record.status,
        record.requestedAt,
        record.reason,
        record.deadlineAt,
        record.waitedMs,
        record.finishedJobs,
        record.error,
        record.by,
        record.waitMs,
        record.startedAt,
        record.completedAt,
        record.cancelledAt,
        record.cancelledBy,
      );
  }

  set(record: RestartRecord): RestartRecord {
    this.save(record);
    return record;
  }
}

export class RestartService {
  constructor(
    private readonly restartStore: RestartStore,
    private readonly notices: {
      emit(input: {
        head?: string;
        text?: string;
        group?: string;
        at?: number | null;
      }): Promise<{ id: string }>;
    },
    private readonly timers: Timers,
    private readonly now: () => number,
    private readonly exitProcess: (code: number) => void,
    private readonly appendLog: (record: Record<string, unknown>) => void,
    private readonly turnCatalog: TurnCatalog,
    private readonly waitMs: number,
    private readonly settleMs: number,
  ) {}

  private time(): number {
    return this.now();
  }

  get = () => this.restartStore.get();

  busyCounts() {
    return this.turnCatalog.busyCountsWithin(this.settleMs);
  }

  finishedSince(atMs: number) {
    return this.turnCatalog.finishedSince(atMs);
  }

  private async noticeRestart(code: string, event: string, fields: Record<string, unknown> = {}) {
    this.appendLog({ event, ...fields });
    try {
      await this.notices.emit({
        head: messageText(code, this.time()),
        group: SYSTEM_GROUP,
        at: this.time(),
      });
    } catch (error) {
      log("warn", "restart-notice", errorMessage(error));
    }
  }

  requestRestart({
    waitMs,
    reason = "",
    by = "",
  }: { waitMs?: number; reason?: string; by?: string } = {}) {
    const previous = this.restartStore.get();
    const seq = Number(previous?.seq ?? 0) + 1;
    const at = this.time();
    const asked = Number(waitMs ?? this.waitMs ?? 0);
    const wait = Number.isFinite(asked) && asked > 0 ? asked : 0;
    const deadlineAt = wait > 0 ? at + wait : null;
    const record: RestartRecord = {
      seq,
      status: "pending",
      requestedAt: at,
      reason: String(reason ?? ""),
      waitMs: wait,
      deadlineAt,
      startedAt: null,
      completedAt: null,
      waitedMs: 0,
      finishedJobs: 0,
      error: null,
      by: String(by ?? ""),
      cancelledAt: null,
      cancelledBy: null,
    };
    this.restartStore.set(record);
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
    const req = this.restartStore.get();
    if (!req) return { rejected: "nothing-pending" };
    if (req.status === "stopping") return { rejected: "already-stopping" };
    if (req.status !== "pending") return { rejected: "nothing-pending" };
    req.status = "cancelled";
    req.cancelledBy = String(by ?? "");
    req.cancelledAt = this.time();
    this.restartStore.save(req);
    this.appendLog({ event: "restart-cancel", request: req.seq, by: req.cancelledBy });
    return { request: req.seq, outcome: "cancelled" };
  }

  async checkRestart(): Promise<string | null> {
    const req = this.restartStore.get();
    if (!req || req.status !== "pending") return null;
    const at = this.time();
    if (req.deadlineAt != null && at >= req.deadlineAt) {
      req.status = "expired";
      req.waitedMs = at - req.requestedAt;
      this.restartStore.save(req);
      await this.noticeRestart("E6001", "restart-expired", {
        request: req.seq,
        waitedMs: req.waitedMs,
      });
      return "expired";
    }
    const settleMs = this.settleMs;
    const busy = this.busyCounts();
    const fresh = this.finishedSince(at - settleMs);
    if (busy.active > 0 || fresh > 0) return null;
    req.status = "stopping";
    req.startedAt = at;
    req.waitedMs = at - req.requestedAt;
    req.finishedJobs = this.finishedSince(req.requestedAt);
    this.restartStore.save(req);
    this.appendLog({
      event: "restart-stopping",
      request: req.seq,
      waitedMs: req.waitedMs,
      finished: req.finishedJobs,
    });
    const timer = this.timers.setTimeout(() => {
      this.appendLog({ event: "restart-exit", request: req.seq });
      this.exitProcess(RESTART_EXIT_CODE);
    }, RESTART_EXIT_DELAY_MS);
    timer.unref?.();
    return "stopping";
  }

  async closeRestartSlot(): Promise<RestartRecord | null> {
    const req = this.restartStore.get();
    if (!req || req.status !== "stopping") return null;
    const at = this.time();
    req.status = "done";
    req.completedAt = at;
    this.restartStore.save(req);
    const waitedMs = Number(req.waitedMs ?? 0);
    const finished = Number(req.finishedJobs ?? 0);
    this.appendLog({ event: "restart-done", request: req.seq, waitedMs, finished });
    const parts = [
      `request ${req.seq}`,
      `waited ${Math.round(waitedMs / 1000)}s`,
      `finished ${finished}`,
    ];
    const upgrade = req.by === AUTO_UPGRADE_BY ? parseUpgradeReason(req.reason) : null;
    if (upgrade) parts.unshift(`v${upgrade.from} -> v${upgrade.to}`);
    else if (String(req.reason ?? "").trim()) parts.push(`reason ${String(req.reason).trim()}`);
    try {
      await this.notices.emit({
        head: messageText(upgrade ? "N1003" : "N1002", at),
        text: parts.join(" · "),
        group: SYSTEM_GROUP,
        at,
      });
    } catch (error) {
      log("warn", "restart-done-notice", errorMessage(error));
    }
    return req;
  }
}
