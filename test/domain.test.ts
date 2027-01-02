import { describe, expect, test } from "bun:test";
import { Turn, isFinished, type TurnState } from "../src/relay/domain/turns/model.ts";
import { Delivery } from "../src/relay/domain/delivery/model.ts";
import { planParts, hashOf, retryPolicy } from "../src/relay/domain/delivery/plan.ts";
import { isQuietAnswer, isQuietBody } from "../src/relay/domain/delivery/rules.ts";
import { Conversation } from "../src/relay/domain/conversations/model.ts";
import {
  createLoop,
  loopDueAt,
  roundTitle,
  validateSchedule,
} from "../src/relay/domain/loops/model.ts";
import { Schedule } from "../src/relay/domain/schedules/model.ts";
import { validateSoulContent, validateSoulName } from "../src/relay/domain/souls/model.ts";
import { parseDurationMs } from "../src/shared/duration.ts";
import { chunkText } from "../src/shared/chunk.ts";
import { parseSlackTs, formatSlackTs } from "../src/shared/time.ts";

function turnState(overrides: Partial<TurnState> = {}): TurnState {
  const now = 1_000;
  return {
    id: "turn-1",
    conversationId: 1,
    loopId: null,
    loopRoundId: null,
    origin: "human",
    status: "queued",
    promptText: "hello",
    promptFile: null,
    promptName: null,
    name: null,
    dedupeId: "d1",
    botId: "pi",
    channel: "C1",
    thread: "1.001",
    replyTo: "1.001",
    messageId: "1.002",
    rootText: "hello",
    boundKey: null,
    channelPost: null,
    authorId: "U1",
    authorBotId: null,
    authorUsername: "hao",
    authorType: "human",
    mentioned: [],
    attachments: [],
    noticeId: null,
    noticeSent: false,
    createdAt: now,
    updatedAt: now,
    dueAt: null,
    expiresAt: null,
    lateMs: null,
    elapsedMs: null,
    attempts: 1,
    retryAt: null,
    emptyRetryAt: null,
    waitFor: null,
    waitLoggedAt: null,
    errorCode: null,
    errorText: null,
    resultText: null,
    raw: null,
    noop: false,
    auto: null,
    mergedInto: null,
    retriedBy: null,
    chain: 0,
    agentSessionId: null,
    instanceId: null,
    lease: null,
    startedAt: null,
    turnStartedAt: null,
    turnWaitingAt: null,
    waitingFirstFrame: false,
    activityOpen: null,
    activityAt: null,
    lastActivityAt: null,
    stallNotifiedAt: null,
    stallSilenceMs: null,
    stallReason: null,
    stallTool: null,
    stallRunningMs: null,
    stallCancelled: false,
    askDeclines: 0,
    askDeclinedAt: null,
    askRestart: false,
    loopNoticeAt: null,
    loopNoticeCount: 0,
    loopParkedAt: null,
    parkedRoundMinutes: null,
    cutoffAt: null,
    cutoffBasis: null,
    autoTerminated: null,
    ...overrides,
  };
}

describe("Turn aggregate", () => {
  test("start only transitions queued turns and binds a lease", () => {
    const turn = new Turn(turnState());
    turn.start({ instanceId: "i1", startedAt: 2_000, at: 2_001 });
    expect(turn.state.status).toBe("running");
    expect(turn.state.instanceId).toBe("i1");
    expect(turn.state.lease?.startedAt).toBe(2_000);
    turn.markAnswered(2_010, "done", "done");
    expect(turn.state.status).toBe("answered");
    turn.settleDelivery({ at: 2_020 });
    expect(turn.state.status).toBe("done");
    expect(isFinished(turn.state)).toBe(true);
    turn.start({ instanceId: "i2", startedAt: 3_000, at: 3_001 });
    expect(turn.state.status).toBe("done");
  });

  test("defer increments attempts and clears lease", () => {
    const turn = new Turn(
      turnState({
        status: "running",
        lease: { pid: 1, startTicks: null, poolId: null, sessionId: null, startedAt: 1 },
      }),
    );
    turn.defer({ retryAt: 4_000, at: 3_000 });
    expect(turn.state.status).toBe("queued");
    expect(turn.state.attempts).toBe(2);
    expect(turn.state.lease).toBeNull();
    expect(turn.state.retryAt).toBe(4_000);
  });

  test("interrupt clears result and lease; scheduled cancellation uses cancelled status", () => {
    const turn = new Turn(turnState({ status: "running", resultText: "partial" }));
    turn.interrupt({ at: 2_000, scheduled: true, error: "interrupted" });
    expect(turn.state.status).toBe("cancelled");
    expect(turn.state.resultText).toBeNull();
    expect(turn.state.errorText).toBe("interrupted");
  });
});

describe("Delivery planning", () => {
  test("plans send, skip, edit and locate-or-send segments", () => {
    const answer = "a".repeat(10);
    const plan = planParts({ answer, chunkLimit: 10, parts: [], canEdit: true });
    expect(plan).toEqual([{ seq: 0, text: answer, action: "send" }]);
    const sent = planParts({
      answer,
      chunkLimit: 10,
      canEdit: true,
      parts: [{ seq: 0, messageId: "m1", hash: hashOf(answer) }],
    });
    expect(sent[0].action).toBe("skip");
    const changed = planParts({
      answer: "b".repeat(10),
      chunkLimit: 10,
      canEdit: true,
      parts: [{ seq: 0, messageId: "m1", hash: hashOf(answer) }],
    });
    expect(changed[0]).toMatchObject({ action: "edit", messageId: "m1" });
    const uncertain = planParts({
      answer,
      chunkLimit: 10,
      canEdit: true,
      parts: [{ seq: 0, messageId: null, hash: hashOf(answer), uncertainSince: 5 }],
    });
    expect(uncertain[0]).toMatchObject({ action: "locate-or-send", since: 5 });
  });

  test("uses media retry policy when only media is missing", () => {
    const media = {
      text: "",
      files: [{ path: "/tmp/a.png", name: "a.png", mime: "image/png", size: 1, mtimeMs: 1 }],
      invalid: [],
    };
    const policy = retryPolicy([], "", media, 4000);
    expect(policy.intervalMs).toBe(60_000);
    const textPolicy = retryPolicy([], "text", null, 4000);
    expect(textPolicy.intervalMs).toBe(30_000);
  });

  test("quiet rules: NOOP only when last non-empty line is NOOP", () => {
    expect(isQuietBody("")).toBe(true);
    expect(isQuietAnswer("prose\n**NOOP**")).toBe(true);
    expect(isQuietAnswer("NOOP\nmore")).toBe(false);
    expect(isQuietBody("normal text")).toBe(false);
  });

  test("Delivery aggregate state transitions", () => {
    const delivery = new Delivery({
      id: "delivery-turn-1",
      turnId: "turn-1",
      target: {
        kind: "reply",
        channel: "C1",
        thread: "1",
        replyTo: "1",
        botId: "pi",
        group: null,
        title: null,
      },
      content: "hello",
      state: "pending",
      attempts: 0,
      failedAt: null,
      error: null,
      retryAt: null,
      createdAt: 1,
      updatedAt: 1,
      parts: [],
    });
    delivery.scheduleRetry(2_000, "boom", 1_000);
    expect(delivery.state.state).toBe("retrying");
    expect(delivery.state.attempts).toBe(1);
    delivery.markDelivered(2_500);
    expect(delivery.state.state).toBe("delivered");
    expect(delivery.state.error).toBeNull();
  });
});

describe("Conversation, Loop, Schedule and Soul models", () => {
  test("conversation reset and active turn", () => {
    const conversation = new Conversation({
      id: 1,
      threadId: 1,
      threadTs: "1.001",
      channel: "C1",
      rootText: "hi",
      rootMessageId: "1.001",
      botId: "pi",
      agentSessionId: "s1",
      activeTurnId: null,
      resetPending: false,
      resetReason: null,
      soulId: null,
      createdAt: 1,
      updatedAt: 1,
    });
    conversation.requestReset("reload", 2);
    expect(conversation.state.resetPending).toBe(true);
    conversation.clearReset(3);
    expect(conversation.state.resetReason).toBeNull();
    expect(conversation.workerSession()).toBe("conversation-1");
  });

  test("loop schedule validation and due time", () => {
    expect(validateSchedule({ cron: "0 9 * * *", nowMs: 1_000 })).toBeNull();
    expect(validateSchedule({ cron: "bad", nowMs: 1_000 })).toBe("bad-cron");
    const loop = createLoop({
      id: "x-slack",
      cron: "0 9 * * *",
      botId: "pi",
      promptFile: "/tmp/p.md",
      now: 0,
    });
    expect(loop.state).toBe("armed");
    expect(Number.isFinite(loopDueAt(loop))).toBe(true);
    expect(roundTitle(loop, 3)).toBe("x-slack · round 3");
  });

  test("schedule aggregate marks fired and merged", () => {
    const schedule = new Schedule({
      id: "schedule-1",
      name: "daily",
      kind: "schedule",
      promptText: "check",
      promptFile: "/tmp/prompt.md",
      dueAt: 1_000,
      expiresAt: 2_000,
      joinCurrent: false,
      lateMs: null,
      waitLoggedAt: null,
      status: "scheduled",
      targetConversationId: 1,
      targetLoopRoundId: null,
      channel: null,
      thread: null,
      replyTo: null,
      botId: null,
      originTurnId: null,
      originDepth: 1,
      firedTurnId: null,
      errorCode: null,
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    schedule.markFired("turn-2", 1_500);
    expect(schedule.state.status).toBe("fired");
    expect(schedule.state.firedTurnId).toBe("turn-2");
  });

  test("soul validation", () => {
    expect(validateSoulName("")).toBe("name-required");
    expect(validateSoulName("helper")).toBeNull();
    expect(validateSoulContent(" ")).toBe("content-required");
    expect(validateSoulContent("</soul>")).toBe("bad-content");
  });
});

describe("shared helpers", () => {
  test("duration, chunk, slack ts", () => {
    expect(parseDurationMs("90s")).toBe(90_000);
    expect(parseDurationMs("1.5h")).toBe(5_400_000);
    expect(parseDurationMs("bad")).toBeNull();
    expect(chunkText("abcdef", 2)).toEqual(["ab", "cd", "ef"]);
    expect(parseSlackTs("1700000000.000100")).toBe(1_700_000_000_000_100);
    expect(formatSlackTs(1_700_000_000_000)).toBe("1700000000.000000");
  });
});

describe("TurnStore id allocation", () => {
  test("uses numeric max so turn-100 follows turn-99, not lexicographic order", async () => {
    const { openStateDb } = await import("../src/infra/sqlite/db.ts");
    const { TurnStore } = await import("../src/relay/adapters/persistence/sqlite/turn-store.ts");
    const db = openStateDb(":memory:");
    const store = new TurnStore(db);
    expect(store.nextId()).toBe("turn-1");
    for (const id of ["turn-1", "turn-9", "turn-100", "turn-42"]) {
      store.insert(new Turn(turnState({ id, conversationId: null, dedupeId: `d-${id}` })));
    }
    expect(store.nextId()).toBe("turn-101");
  });
});
