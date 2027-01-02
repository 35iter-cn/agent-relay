import { describe, expect, test } from "bun:test";
import type { NoticeService } from "../src/relay/application/usecases/notices/service.ts";
import type { TurnCatalog } from "../src/relay/application/usecases/turns/catalog.ts";
import type { RestartRecord, RestartRepository } from "../src/relay/application/ports/runtime.ts";
import { CancelRestart } from "../src/relay/application/usecases/runtime/cancel-restart.ts";
import { CheckRestart } from "../src/relay/application/usecases/runtime/check-restart.ts";
import { CloseRestartSlot } from "../src/relay/application/usecases/runtime/close-restart-slot.ts";
import { GetRestart } from "../src/relay/application/usecases/runtime/get-restart.ts";
import { GetRestartActivity } from "../src/relay/application/usecases/runtime/get-restart-activity.ts";
import { RequestRestart } from "../src/relay/application/usecases/runtime/request-restart.ts";
import type { TimerHandle, Timers } from "../src/shared/clock.ts";

function record(overrides: Partial<RestartRecord> = {}): RestartRecord {
  return {
    seq: 1,
    status: "pending",
    requestedAt: Date.now(),
    reason: "",
    waitMs: 0,
    deadlineAt: null,
    startedAt: null,
    completedAt: null,
    waitedMs: 0,
    finishedJobs: 0,
    error: null,
    by: "",
    cancelledAt: null,
    cancelledBy: null,
    ...overrides,
  };
}

function fakeTimer() {
  return { unref() {} } as unknown as TimerHandle;
}

describe("runtime restart use cases", () => {
  test("request supersedes the previous slot and records the requested wait", () => {
    const repo: RestartRepository & { current: RestartRecord | null } = {
      current: record({ seq: 4 }),
      get() {
        return this.current;
      },
      save(value) {
        this.current = value;
      },
    };
    const logs: Array<Record<string, unknown>> = [];
    const activity = new GetRestartActivity(
      { busyCountsWithin: () => ({ running: 1, queued: 2, active: 3, fresh: 0 }) } as never,
      15_000,
    );
    const request = new RequestRestart(repo, activity, (entry) => logs.push(entry), 5_000);
    const outcome = request.execute({ waitMs: 0, reason: "manual", by: "hao" });
    expect(outcome).toMatchObject({
      request: 5,
      status: "pending",
      active: 3,
      queued: 2,
      superseded: 4,
      deadlineAt: null,
    });
    expect(repo.current).toMatchObject({
      seq: 5,
      status: "pending",
      reason: "manual",
      by: "hao",
      waitMs: 0,
      deadlineAt: null,
    });
    expect(logs[0]).toMatchObject({
      event: "restart-request",
      request: 5,
      replaced: 4,
      waitMs: 0,
      active: 3,
      queued: 2,
    });
    expect(new GetRestart(repo).execute()).toBe(repo.current);
  });

  test("cancel refuses missing, stopping, and non-pending slots and cancels pending", () => {
    const logs: Array<Record<string, unknown>> = [];
    let current: RestartRecord | null = null;
    const repo: RestartRepository = {
      get: () => current,
      save: (value) => {
        current = value;
      },
    };
    const cancel = new CancelRestart(repo, (entry) => logs.push(entry));
    expect(cancel.execute({ by: "hao" })).toEqual({ rejected: "nothing-pending" });
    current = record({ status: "stopping" });
    expect(cancel.execute({ by: "hao" })).toEqual({ rejected: "already-stopping" });
    current = record({ status: "done" });
    expect(cancel.execute({ by: "hao" })).toEqual({ rejected: "nothing-pending" });
    current = record({ status: "pending", seq: 7 });
    expect(cancel.execute({ by: "hao" })).toEqual({ request: 7, outcome: "cancelled" });
    expect(current).toMatchObject({ status: "cancelled", cancelledBy: "hao" });
    expect(current?.cancelledAt).toBeNumber();
    expect(logs[0]).toMatchObject({ event: "restart-cancel", request: 7, by: "hao" });
  });

  test("check expires overdue slots, waits on busy turns, and schedules exit when idle", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const notices: Array<{ head?: string; text?: string; group?: string }> = [];
    let current: RestartRecord | null = record({
      deadlineAt: Date.now() - 1,
    });
    const repo: RestartRepository = {
      get: () => current,
      save: (value) => {
        current = value;
      },
    };
    let activity = { running: 0, queued: 0, active: 0, fresh: 0 };
    const activityPort = {
      execute: () => activity,
    } as GetRestartActivity;
    const catalog = {
      finishedSince: () => 2,
    } as unknown as TurnCatalog;
    const timers: Timers = {
      setTimeout: () => fakeTimer(),
      setInterval: () => fakeTimer(),
      clearTimeout: () => {},
      clearInterval: () => {},
    };
    const exits: number[] = [];
    const check = new CheckRestart(
      repo,
      activityPort,
      catalog,
      timers,
      (code) => exits.push(code),
      (entry) => logs.push(entry),
      {
        emit: async (input: { head?: string; text?: string; group?: string }) => {
          notices.push(input);
          return { id: "ntc-1" };
        },
      } as unknown as NoticeService,
    );
    expect(await check.execute()).toBe("expired");
    expect(current).toMatchObject({ status: "expired" });
    expect(notices[0]?.head).toContain("E6001");
    expect(logs[0]).toMatchObject({ event: "restart-expired", request: 1 });

    current = record({ requestedAt: Date.now() - 500 });
    activity = { running: 1, queued: 0, active: 1, fresh: 0 };
    expect(await check.execute()).toBeNull();
    activity = { running: 0, queued: 0, active: 0, fresh: 1 };
    expect(await check.execute()).toBeNull();

    let scheduled: { fn: () => void; ms: number } | null = null;
    const liveTimers: Timers = {
      setTimeout(fn, ms) {
        scheduled = { fn, ms };
        return fakeTimer();
      },
      setInterval: () => fakeTimer(),
      clearTimeout: () => {},
      clearInterval: () => {},
    };
    const checkIdle = new CheckRestart(
      repo,
      { execute: () => ({ running: 0, queued: 0, active: 0, fresh: 0 }) } as GetRestartActivity,
      catalog,
      liveTimers,
      (code) => exits.push(code),
      (entry) => logs.push(entry),
      { emit: async () => ({ id: "ntc-1" }) } as unknown as NoticeService,
    );
    expect(await checkIdle.execute()).toBe("stopping");
    expect(current).toMatchObject({ status: "stopping", finishedJobs: 2 });
    expect(logs.at(-1)).toMatchObject({ event: "restart-stopping", request: 1, finished: 2 });
    expect(scheduled).not.toBeNull();
    scheduled?.fn();
    expect(exits).toEqual([75]);
    expect(logs.at(-1)).toMatchObject({ event: "restart-exit", request: 1 });
  });

  test("close slot marks done and sends N1002 or N1003 for auto upgrades", async () => {
    const notices: Array<{ head?: string; text?: string; group?: string }> = [];
    const logs: Array<Record<string, unknown>> = [];
    let current: RestartRecord | null = record({
      status: "stopping",
      waitedMs: 2_500,
      finishedJobs: 3,
      reason: "manual",
    });
    const repo: RestartRepository = {
      get: () => current,
      save: (value) => {
        current = value;
      },
    };
    const close = new CloseRestartSlot(
      repo,
      {
        emit: async (input: { head?: string; text?: string; group?: string }) => {
          notices.push(input);
          return { id: "ntc-1" };
        },
      } as unknown as NoticeService,
      (entry) => logs.push(entry),
    );
    expect(await close.execute()).toMatchObject({ status: "done" });
    expect(notices[0]?.head).toContain("N1002");
    expect(notices[0]?.text).toContain("reason manual");
    expect(logs[0]).toMatchObject({ event: "restart-done", request: 1, finished: 3 });

    current = record({
      status: "stopping",
      waitedMs: 1_000,
      finishedJobs: 0,
      by: "auto-upgrade",
      reason: "0.4.0 -> 0.5.0",
    });
    notices.length = 0;
    expect(await close.execute()).toMatchObject({ status: "done" });
    expect(notices[0]?.head).toContain("N1003");
    expect(notices[0]?.text).toContain("v0.4.0 -> v0.5.0");
  });
});
