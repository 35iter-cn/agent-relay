import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NoticeStore } from "../src/relay/adapters/persistence/sqlite/notice-store.ts";
import { NoticeService } from "../src/relay/application/usecases/notices/service.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { SoulStore } from "../src/relay/adapters/persistence/sqlite/soul-store.ts";
import { SoulCatalog } from "../src/relay/application/usecases/souls/catalog.ts";
import { SaveSoul } from "../src/relay/application/usecases/souls/save-soul.ts";
import { DeleteSoul } from "../src/relay/application/usecases/souls/delete-soul.ts";
import { BindSoul } from "../src/relay/application/usecases/souls/bind-soul.ts";
import { SoulService } from "../src/relay/application/usecases/souls/service.ts";
import { ConversationService } from "../src/relay/application/usecases/conversations/service.ts";
import { ConversationStore } from "../src/relay/adapters/persistence/sqlite/conversation-store.ts";
import { TurnStore } from "../src/relay/adapters/persistence/sqlite/turn-store.ts";
import { Turn } from "../src/relay/domain/turns/model.ts";
import { resolveCliIdentity } from "../src/cli/identity.ts";
import {
  fakePlatform,
  inbound,
  makeConfig,
  makeCore,
  scriptedWorker,
  waitFor,
} from "./fixtures/harness.ts";

let commandSeq = 0;

function writeCommand(config: ReturnType<typeof makeConfig>, command: Record<string, unknown>) {
  const dir = config.commandDir();
  mkdirSync(dir, { recursive: true });
  commandSeq += 1;
  const file = join(dir, `cmd-${String(commandSeq).padStart(3, "0")}.json`);
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...command }));
  return file;
}

describe("notices and souls", () => {
  test("notice emit stores channel and matches reply ids", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const db = openStateDb(":memory:");
    const store = new NoticeStore(db);
    const service = new NoticeService(store, {
      execute: (text: string, opts?: Record<string, unknown>) =>
        platform.postNotice(text, opts as never),
    } as never);
    const notice = await service.emit({
      head: "N1001:2027-01-01T00:00:00+08:00 Relay started",
      text: "detail",
      prompt: "reply prompt",
      group: "system",
    });
    expect(notice.id).toBe("ntc-1");
    expect(notice.channel).toBe("C0SYSTEM");
    expect(service.get("ntc-1")?.text).toContain("detail");
    expect(service.match(["n1"])?.id).toBe("ntc-1");
    expect(store.nextSeq()).toBe(2);
  });

  test("soul CRUD binds conversation and clears sessions", () => {
    const db = openStateDb(":memory:");
    const now = () => 1_000;
    const conversations = new ConversationService(new ConversationStore(db), now);
    const conversation = conversations.ensure({
      channel: "C1",
      threadTs: "1700000000.000100",
      botId: "pi",
    });
    conversations.adoptSession(conversation.id, "sess-1");
    const store = new SoulStore(db);
    const service = new SoulService(
      new SoulCatalog(store),
      new SaveSoul(store, now),
      new DeleteSoul(store),
      new BindSoul(store),
    );
    expect(service.save({ name: "helper", content: "be helpful" }).ok).toBe(true);
    expect(service.save({ name: "bad name", content: "x" }).refused).toBe("bad-name");
    expect(service.save({ name: "helper", content: "be helpful" }).changed).toBe(false);
    expect(service.bind(conversation.id, "helper").ok).toBe(true);
    const after = conversations.byId(conversation.id)!;
    expect(after.state.soulId).not.toBeNull();
    expect(after.state.resetPending).toBe(true);
    expect(after.agentSessionId).toBeNull();
    expect(service.forConversation(conversation.id)?.name).toBe("helper");
    expect(service.delete("helper").ok).toBe(true);
    expect(service.byName("helper")).toBeNull();
  });
});

describe("CLI identity resolution", () => {
  test("finds conversation and loop round from the single harness session env and reports ambiguity", () => {
    const db = openStateDb(":memory:");
    const conversations = new ConversationService(new ConversationStore(db), () => 1_000);
    const convA = conversations.ensure({
      channel: "C1",
      threadTs: "1700000000.000100",
      botId: "pi",
    });
    const convB = conversations.ensure({
      channel: "C1",
      threadTs: "1700000000.000200",
      botId: "pi",
    });
    const turns = new TurnStore(db);
    const make = (id: string, conversationId: number, sessionId: string) =>
      turns.insert(
        new Turn({
          id,
          conversationId,
          loopId: null,
          loopRoundId: null,
          origin: "human",
          status: "done",
          promptText: "hi",
          promptFile: null,
          promptName: null,
          name: null,
          dedupeId: id,
          botId: "pi",
          channel: "C1",
          thread: conversationId === convA.id ? "1700000000.000100" : "1700000000.000200",
          replyTo: null,
          messageId: null,
          rootText: "hi",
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
          createdAt: 1_000,
          updatedAt: 1_000,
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
          agentSessionId: sessionId,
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
        }),
      );
    make("turn-1", convA.id, "sess-a");
    make("turn-2", convB.id, "sess-b");
    const one = resolveCliIdentity(db, { PI_SESSION_ID: "sess-a" } as NodeJS.ProcessEnv);
    expect(one.conversationId).toBe(convA.id);
    expect(one.thread).toBe("1700000000.000100");
    expect(one.ambiguous).toBe(false);
    const ambiguous = resolveCliIdentity(db, {
      PI_SESSION_ID: "sess-a",
      CLAUDE_CODE_SESSION_ID: "sess-b",
    } as NodeJS.ProcessEnv);
    expect(ambiguous.ambiguous).toBe(true);
    const none = resolveCliIdentity(db, {} as NodeJS.ProcessEnv);
    expect(none.source).toBeNull();
  });
});

describe("daemon command protocol", () => {
  test("drains schedule, notice, soul, conversation and turn commands", async () => {
    const config = makeConfig();
    const platform = fakePlatform(config);
    const worker = scriptedWorker({ answer: "done" });
    const core = makeCore(config, platform, worker);
    await core.handle(inbound({ text: "first" }));
    await core.startDueDeliveries();
    await waitFor(() => core.services.turns.list().some((t) => t.state.status === "done"));
    const conversation = core.services.conversations.list()[0];

    writeCommand(config, {
      op: "schedule-create",
      name: "later",
      prompt: "do later",
      dueAt: new Date(Date.now() + 60_000).toISOString(),
      conversationId: conversation.id,
      identitySource: "PI_SESSION_ID",
    });
    writeCommand(config, {
      op: "notice-emit",
      head: "N9000:2027-01-01T00:00:00+08:00 External",
      text: "hello notice",
      group: "system",
    });
    writeCommand(config, { op: "soul-set", name: "helper", content: "be helpful" });
    writeCommand(config, { op: "soul-load", name: "helper", conversationId: conversation.id });
    writeCommand(config, { op: "conversation-status", conversationId: conversation.id });
    writeCommand(config, { op: "turn-list", conversationId: conversation.id });
    await core.drainCommands();

    const dir = config.commandDir();
    const results = readdirSync(dir)
      .filter((name) => name.endsWith(".result"))
      .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>);
    expect(results.every((result) => result.ok === true)).toBe(true);
    expect(results.some((result) => result.id === "ntc-1")).toBe(true);
    expect(results.some((result) => Array.isArray(result.rows) && result.rows.length === 1)).toBe(
      true,
    );
    const statusResult = results.find((result) => result.reset_pending === true);
    expect(statusResult?.conversation).toBe(conversation.id);
    expect(statusResult?.soul).toBe("helper");
    expect(core.services.schedules.byName("later")).not.toBeNull();
    const logDir = join(config.logDir, "slack");
    const logText = readdirSync(logDir)
      .map((name) => readFileSync(join(logDir, name), "utf8"))
      .join("");
    expect(logText).toContain('"event":"command-schedule"');
    expect(logText).toContain('"source":"PI_SESSION_ID"');
    await core.shutdown();
  });
});
