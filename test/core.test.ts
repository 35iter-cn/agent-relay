import { afterEach, describe, expect, jest, test } from "bun:test";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  fakePlatform,
  inbound,
  makeConfig,
  makeCore,
  scriptedWorker,
  waitFor,
} from "./fixtures/harness.ts";

afterEach(() => {
  jest.useRealTimers();
});

describe("core conversation flow", () => {
  test("human inbound creates a turn, prompts the worker and delivers one reply", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ answer: "hello back" });
    const core = makeCore(config, platform, worker);
    const outcome = await core.handle(inbound({ text: "say hi" }));
    expect(outcome).toBe("accepted");
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "done"));
    expect(platform.recorded.replies).toHaveLength(1);
    expect(platform.recorded.replies[0].text).toBe("hello back");
    expect(worker.prompts[0]).toContain("<message>say hi</message>");
    expect(platform.recorded.progress.length).toBeGreaterThan(0);
    expect(platform.recorded.progressDone.length).toBeGreaterThan(0);
    await core.shutdown();
  });

  test("duplicate dedupe id is ignored", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ answer: "ok" });
    const core = makeCore(config, platform, worker);
    const message = inbound({ dedupeId: "pi:dup" });
    expect(await core.handle(message)).toBe("accepted");
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "done"));
    expect(await core.handle(message)).toBe("duplicate");
    expect(core.services.turns.list()).toHaveLength(1);
    await core.shutdown();
  });

  test("delivery retry schedules and then succeeds", async () => {
    const config = makeConfig();
    const base = fakePlatform(config);
    let attempts = 0;
    const replies: string[] = [];
    const platform = {
      ...base,
      recorded: base.recorded,
      async reply(ctx: unknown, text: string) {
        attempts += 1;
        if (attempts <= 3) {
          const error = new Error("temporary") as Error & { retryable?: boolean };
          error.retryable = true;
          throw error;
        }
        replies.push(text);
        return { messageId: "m-ok", channel: (ctx as { channel?: string })?.channel ?? "C1" };
      },
    };
    platform.recorded = base.recorded;
    let clock = 10_000;
    jest.setSystemTime(new Date(clock));
    const worker = scriptedWorker({ answer: "retry me" });
    const core = makeCore(config, platform as never, worker, { deliveryRetryMs: 1 });
    await core.handle(inbound());
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "retrying"));
    clock += 60_000;
    jest.setSystemTime(new Date(clock));
    await core.startDueDeliveries();
    jest.useRealTimers();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "done"));
    expect(replies).toEqual(["retry me"]);
    await core.shutdown();
  });

  test("conversation reset makes the next prompt a cold start with reload note", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ answer: "first" });
    const core = makeCore(config, platform, worker);
    await core.handle(inbound());
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "done"));
    const conversation = core.services.conversations.list()[0];
    expect(core.services.conversations.requestReset(conversation.id, "reload")).toBe(true);
    // answer second turn with a new worker response
    (
      worker.instances[0].handle as unknown as { state: () => Promise<{ sessionId: string }> }
    ).state = async () => ({ sessionId: "sess-2" });
    const core2 = core;
    const second = await core2.handle(inbound({ text: "again" }));
    expect(second).toBe("accepted");
    await core2.startDueDeliveries();
    await waitFor(
      () => core2.services.turns.list().filter((t) => t.state.status === "done").length >= 2,
    );
    const allPrompts = worker.prompts.join("\n---\n");
    expect(allPrompts).toContain("RELOAD reload");
    await core.shutdown();
  });

  test("stopSession cancels the running turn", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ hold: true });
    const core = makeCore(config, platform, worker);
    await core.handle(inbound());
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "running"));
    await core.stopSession({ channel: "C1", thread: "1700000000.000100", botId: "pi" });
    await waitFor(() =>
      core.services.turns
        .list()
        .some((t) => t.state.status === "interrupted" || t.state.status === "cancelled"),
    );
    expect(platform.recorded.replies).toHaveLength(0);
    await core.shutdown();
  });
});

describe("core schedules and loops", () => {
  test("schedule fires into the conversation and delivers its answer", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ answer: "scheduled answer" });
    let clock = 100_000;
    jest.setSystemTime(new Date(clock));
    const core = makeCore(config, platform, worker);
    await core.handle(inbound());
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "done"));
    const conversation = core.services.conversations.list()[0];
    const created = core.services.schedules.schedule({
      name: "later",
      prompt: "check things",
      dueAt: clock + 60_000,
      conversationId: conversation.id,
    });
    expect(created.rejected).toBeUndefined();
    clock += 61_000;
    jest.setSystemTime(new Date(clock));
    expect(await core.services.schedules.startDue(clock)).toBe(1);
    await core.startDueDeliveries();
    jest.useRealTimers();
    await waitFor(() => platform.recorded.replies.some((r) => r.text === "scheduled answer"));
    expect(worker.prompts.join("\n")).toContain("SCHEDULED schedule later check things");
    await core.shutdown();
  });

  test("loop round delivers a notice title and records its outcome", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ answer: "loop output" });
    const core = makeCore(config, platform, worker);
    const id = "daily-slack";
    const dir = join(config.configDir, "prompts", "loops", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "prompt.md"), "run the daily check");
    const created = core.services.loops.create({
      id,
      cron: "0 9 * * *",
      title: "Daily",
      botId: "pi",
    });
    expect(created.refused).toBeUndefined();
    const loop = core.services.loops.get(id)!;
    const turn = core.services.loops.runRound(loop, { trigger: "manual" });
    expect(turn).not.toBeNull();
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "done"));
    expect(platform.recorded.notices.some((n) => n.text.includes("Daily · round 1"))).toBe(true);
    const rounds = core.services.loops.rounds(id);
    expect(rounds[0].outcome).toBe("ok");
    expect(core.services.loops.get(id)!.lastOutcome).toBe("ok");
    await core.shutdown();
  });

  test("loop round with NOOP becomes noop outcome and does not post a notice", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ answer: "some prose\nNOOP" });
    const core = makeCore(config, platform, worker);
    const id = "quiet-slack";
    const dir = join(config.configDir, "prompts", "loops", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "prompt.md"), "run quietly");
    core.services.loops.create({ id, cron: "0 9 * * *", botId: "pi" });
    core.services.loops.runRound(core.services.loops.get(id)!, { trigger: "manual" });
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "done"));
    expect(platform.recorded.notices).toHaveLength(0);
    expect(core.services.loops.rounds(id)[0].outcome).toBe("noop");
    await core.shutdown();
  });

  test("loop pause and resume state", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ answer: "ok" });
    const core = makeCore(config, platform, worker);
    const id = "state-slack";
    mkdirSync(join(config.configDir, "prompts", "loops", id), { recursive: true });
    writeFileSync(join(config.configDir, "prompts", "loops", id, "prompt.md"), "do");
    core.services.loops.create({ id, cron: "0 9 * * *", botId: "pi" });
    expect(core.services.loops.setState(id, "paused").state).toBe("paused");
    expect(core.services.loops.setState(id, "armed").state).toBe("armed");
    await core.shutdown();
  });
});

describe("additional core regressions", () => {
  test("redeliver resends a failed delivery through the outbox", async () => {
    const config = makeConfig();
    const base = fakePlatform(config);
    let fail = true;
    const replies: string[] = [];
    const platform = {
      ...base,
      recorded: base.recorded,
      async reply(ctx: unknown, text: string) {
        if (fail) {
          const error = new Error("permanent") as Error & { retryable?: boolean };
          error.retryable = false;
          throw error;
        }
        replies.push(text);
        return {
          messageId: "m-redeliver",
          channel: (ctx as { channel?: string })?.channel ?? "C1",
        };
      },
    };
    const worker = scriptedWorker({ answer: "retry body" });
    const core = makeCore(config, platform as never, worker, { deliveryRetryMs: 1 });
    await core.handle(inbound());
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "failed"));
    fail = false;
    const turn = core.services.turns.list()[0];
    const outcome = await core.services.turns.redeliver({ turn: turn.id });
    expect(outcome.outcome).toBe("delivered");
    expect(replies).toEqual(["retry body"]);
    expect(core.services.turns.byId(turn.id)?.state.status).toBe("done");
    await core.shutdown();
  });

  test("orphan turn_start/turn_settled opens an auto-wake turn and delivers", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ answer: "first" });
    const core = makeCore(config, platform, worker);
    await core.handle(inbound());
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "done"));
    const instance = worker.instances[0];
    instance.emit({ type: "turn_start" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    instance.emit({ type: "turn_settled", text: "wake up", stopReason: "stop" });
    await waitFor(() =>
      core.services.turns
        .list()
        .some((t) => t.state.origin === "auto_wake" && t.state.status === "done"),
    );
    expect(platform.recorded.replies.some((r) => r.text === "wake up")).toBe(true);
    await core.shutdown();
  });

  test("backlog rejection does not poison the dedupe id", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    let release: (() => void) | null = null;
    const baseFactory = scriptedWorker({ answer: "one" });
    const worker = {
      ...baseFactory,
      factory: (options: unknown) => {
        const handle = baseFactory.factory(options as never);
        const prompt = handle.prompt.bind(handle);
        let first = true;
        handle.prompt = async (input) => {
          if (first) {
            first = false;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return prompt(input);
        };
        return handle;
      },
    };
    const core = makeCore(config, platform, worker, { backlogLimit: 1 });
    const first = inbound({ dedupeId: "pi:first", text: "first" });
    expect(await core.handle(first)).toBe("accepted");
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "running"));
    const second = inbound({ dedupeId: "pi:second", text: "second" });
    expect(await core.handle(second)).toBe("accepted");
    const third = inbound({ dedupeId: "pi:third", text: "third" });
    expect(await core.handle(third)).toBe("backlog");
    release?.();
    await waitFor(
      () => core.services.turns.list().filter((t) => t.state.status === "done").length >= 1,
    );
    // the same dedupe id can be accepted again once the backlog drained
    expect(await core.handle(third)).toBe("accepted");
    await core.shutdown();
  });

  test("cancelled loop round is recorded as cancelled and does not grow failStreak", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ hold: true });
    const core = makeCore(config, platform, worker);
    const id = "cancel-slack";
    mkdirSync(join(config.configDir, "prompts", "loops", id), { recursive: true });
    writeFileSync(join(config.configDir, "prompts", "loops", id, "prompt.md"), "do");
    core.services.loops.create({ id, cron: "0 9 * * *", botId: "pi" });
    const turn = core.services.loops.runRound(core.services.loops.get(id)!, { trigger: "manual" })!;
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.byId(turn.id)?.state.status === "running");
    await core.services.turns.cancelTurn({ turn: turn.id });
    const round = core.services.loops.rounds(id)[0];
    expect(round.outcome).toBe("cancelled");
    expect(core.services.loops.get(id)!.failStreak).toBe(0);
    await core.shutdown();
  });

  test("join wake steers into the active running turn instead of creating another", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ hold: true });
    const core = makeCore(config, platform, worker);
    await core.handle(inbound({ text: "long work" }));
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "running"));
    const conversation = core.services.conversations.list()[0];
    const result = core.services.schedules.schedule({
      name: "wake-now",
      prompt: "join message",
      join: true,
      dueAt: new Date(Date.now() - 1000).toISOString(),
      conversationId: conversation.id,
    });
    expect(result.rejected).toBeUndefined();
    await waitFor(() => core.services.schedules.byName("wake-now")?.state.status === "merged");
    expect(worker.steers.join("\n")).toContain("join message");
    expect(core.services.turns.list()).toHaveLength(1);
    await core.shutdown();
  });
});
