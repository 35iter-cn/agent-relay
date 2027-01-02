import { describe, expect, test } from "bun:test";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { MetaStore } from "../src/adapters/persistence/sqlite/meta-store.ts";
import { SlackStateStore } from "../src/adapters/persistence/sqlite/slack-state-store.ts";
import { SlackStatusBoard } from "../src/adapters/slack/status-board.ts";
import { ComposeSlackReply } from "../src/adapters/slack/usecases/compose-slack-reply.ts";
import { DeliverSlackReply } from "../src/adapters/slack/usecases/deliver-slack-reply.ts";
import { EditSlackMessage } from "../src/adapters/slack/usecases/edit-slack-message.ts";
import { SendSlackNotice } from "../src/adapters/slack/usecases/send-slack-notice.ts";
import { acceptsEvent } from "../src/adapters/slack/model/events.ts";
import { slackPartIssues } from "../src/adapters/slack/model/markdown.ts";
import { routeInbound } from "../src/adapters/slack/model/route.ts";
import {
  parseSessionKey,
  resolveThread,
  sessionFor,
} from "../src/adapters/slack/model/thread-key.ts";
import { createRelay } from "../src/cli/composition.ts";
import { normalizeConfig } from "../src/infra/config/config.ts";
import { makeConfig } from "./fixtures/harness.ts";

function fakeWorkspace(
  config = makeConfig(),
  apiImpl?: (method: string, params: Record<string, unknown>) => Promise<unknown>,
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const api = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (apiImpl) return apiImpl(method, params);
    return { ok: true, ts: `ts-${calls.length}`, channel: params.channel };
  };
  const bot = { name: "pi", botToken: "xoxb-x", appToken: "xapp-x", botUser: "U0BOT", agent: "pi" };
  const workspace = {
    name: "slack",
    surface: "this thread",
    bots: { pi: bot },
    botIds: ["pi"],
    primaryId: "pi",
    primary: bot,
    defaultChannel: "C1",
    relayConfig: config,
    apiForBot: () => api,
    apiFormForBot: () => api,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ ok: true }),
      arrayBuffer: async () => new ArrayBuffer(0),
    }),
    botOf: () => bot,
    botIdOf: () => "pi",
    speakerIdForBot: (id: string) => (id === "pi" ? "U0BOT" : id),
    normalizeSpeakerId: (id: unknown) => (id === "pi" ? "U0BOT" : String(id ?? "")),
    splitLabel: (label: unknown) => ({ username: String(label ?? "unknown"), userId: "U1" }),
  };
  const state = {
    crossHostNotices: () => ({}),
    setCrossHost: () => {},
    setThreadSpeakers: () => {},
    threadSpeakers: () => [],
  };
  const directory = {
    ensure: async () => {},
    known: () => true,
    isBot: () => false,
  };
  return { workspace, state, directory, calls };
}

describe("Slack context", () => {
  test("thread keys round-trip and routing keeps bare replies with the speaker", () => {
    const key = sessionFor("1700000000.000100", "pi");
    expect(key).toBe("slack-1700000000000100-pi");
    expect(parseSessionKey(key)).toEqual({ tsDigits: "1700000000000100", botId: "pi" });
    expect(resolveThread(key)).toBe("1700000000.000100");
    const event = {
      type: "message",
      user: "U_HUMAN",
      channel: "C1",
      ts: "1700000000.000200",
      thread_ts: "1700000000.000100",
      text: "follow up",
    };
    expect(acceptsEvent(event).ok).toBe(true);
    const targets = routeInbound(event, {
      bots: { pi: { botUser: "U0BOT" } },
      members: new Set(["pi"]),
      threadOwner: (_thread, id) => id === "pi",
    });
    expect(targets).toEqual([{ botId: "pi", thread: "1700000000.000100" }]);
  });

  test("deliver posts blocks and never falls back to markdown_text", async () => {
    const { workspace, state, directory, calls } = fakeWorkspace();
    const deliver = new DeliverSlackReply(
      workspace as never,
      state as never,
      directory as never,
      new ComposeSlackReply(),
    );
    const [part] = new ComposeSlackReply().parts("1. one\n2. two\n   - child\n3. three");
    const sent = await deliver.execute({ channel: "C1", replyTo: "1.0", botId: "pi" }, part);
    expect(sent.messageId).toBe("ts-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("chat.postMessage");
    expect(calls[0].params.blocks[0].type).toBe("rich_text");
    expect(calls[0].params.text).toContain("3. three");
    expect(calls[0].params).not.toHaveProperty("markdown_text");
  });

  test("slackFormat switches between markdown and rich_text blocks", () => {
    const source = "1. one\n2. two\n   - child\n3. three";
    const markdown = new ComposeSlackReply("markdown").parts(source)[0];
    const rich = new ComposeSlackReply("rich_text").parts(source)[0];
    expect(markdown.blocks[0].type).toBe("markdown");
    expect(rich.blocks[0].type).toBe("rich_text");
    expect(markdown.hash).not.toBe(rich.hash);
    expect(slackPartIssues(markdown)).toEqual([]);
    expect(slackPartIssues(rich)).toEqual([]);
  });

  test("config defaults to rich_text blocks and accepts the markdown switch", () => {
    const base = {
      bots: [{ name: "pi", appToken: "xapp-x", botToken: "xoxb-x", botUser: "U0BOT", agent: "pi" }],
      groups: [{ name: "system", channel: "C0SYSTEM" }],
    };
    expect(normalizeConfig(base)).toMatchObject({ slackFormat: "rich_text", problems: [] });
    expect(normalizeConfig({ ...base, slackFormat: "markdown" }).slackFormat).toBe("markdown");
    expect(normalizeConfig({ ...base, slackFormat: "other" }).problems).toContain(
      'config.slackFormat: expected "markdown" or "rich_text"',
    );
  });

  test("deliver rejects invalid blocks without retrying in text mode", async () => {
    const { workspace, state, directory, calls } = fakeWorkspace(makeConfig(), async () => ({
      ok: false,
      error: "invalid_blocks",
    }));
    const deliver = new DeliverSlackReply(
      workspace as never,
      state as never,
      directory as never,
      new ComposeSlackReply(),
    );
    const [part] = new ComposeSlackReply().parts("hello");
    let caught: unknown;
    try {
      await deliver.execute({ channel: "C1", thread: "1", botId: "pi" }, part);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "invalid_blocks", retryable: false });
    expect(String(caught)).toContain("invalid_blocks");
    expect(calls).toHaveLength(1);
    expect(calls[0].params).not.toHaveProperty("markdown_text");
  });

  test("edit and notice also send blocks", async () => {
    const { workspace, state, calls } = fakeWorkspace();
    const compose = new ComposeSlackReply();
    const edit = new EditSlackMessage(workspace as never);
    expect(
      await edit.execute({ channel: "C1", botId: "pi" }, "ts-1", compose.parts("updated")[0]),
    ).toBe(true);
    expect(calls[0].method).toBe("chat.update");
    expect(calls[0].params.blocks).toBeArray();
    const notice = new SendSlackNotice(workspace as never, state as never, compose);
    const result = await notice.execute("N9000: now Hello", { group: "system", botId: "pi" });
    expect(result.messageId).toBe("ts-2");
    expect(calls[1].method).toBe("chat.postMessage");
    expect(calls[1].params.blocks).toBeArray();
  });

  test("compose hashes are deterministic and changes with the rendered blocks", () => {
    const compose = new ComposeSlackReply();
    const source = "1. one\n2. two\n   - child\n3. three";
    const first = compose.parts(source);
    const second = compose.parts(source);
    expect(first.map((part) => part.hash)).toEqual(second.map((part) => part.hash));
    expect(first.every((part) => slackPartIssues(part).length === 0)).toBe(true);
    expect(first[0].hash).not.toBe(compose.parts("1. one")[0].hash);
  });

  test("accepts bot handoffs only when the receiver is mentioned with a body", () => {
    const base = {
      type: "message",
      user: "U0AAA",
      bot_id: "B0AAA",
      channel: "C1",
      ts: "1.1",
      thread_ts: "1.0",
    };
    const mentioned = "<@U0BBB> please do this";
    const catalog = {
      botUsers: new Set(["U0AAA", "U0BBB"]),
      botIds: new Set(["B0AAA", "B0BBB"]),
    };
    expect(
      acceptsEvent({ ...base, text: mentioned }, { ...catalog, botUser: "U0AAA", botId: "B0AAA" }),
    ).toMatchObject({ ok: false, why: "bot" });
    const verdict = acceptsEvent(
      { ...base, text: mentioned },
      { ...catalog, botUser: "U0BBB", botId: "B0BBB" },
    );
    expect(verdict).toMatchObject({ ok: true, relayed: true, thread: "1.0" });
    expect(
      acceptsEvent({ ...base, text: "<@U0BBB>" }, { ...catalog, botUser: "U0BBB", botId: "B0BBB" })
        .why,
    ).toBe("empty-text");
  });

  test("routing prioritizes explicit mentions, owners, and single-bot fallback", () => {
    const bots = { a: { botUser: "U0AAA" }, b: { botUser: "U0BBB" }, c: { botUser: "U0CCC" } };
    const event = {
      type: "message",
      user: "U1",
      channel: "C1",
      ts: "1.2",
      thread_ts: "1.1",
      text: "<@U0BBB> hi",
    };
    expect(
      routeInbound(event, { bots, members: new Set(["a", "b"]) }).map((target) => target.botId),
    ).toEqual(["b"]);
    expect(
      routeInbound(
        { ...event, text: "bare reply" },
        { bots, members: new Set(["a", "b"]), threadOwner: (_thread, id) => id === "a" },
      ).map((target) => target.botId),
    ).toEqual(["a"]);
    expect(
      routeInbound(
        { ...event, text: "bare reply" },
        { bots, members: new Set(["a"]), rosterKnown: true },
      ).map((target) => target.botId),
    ).toEqual(["a"]);
    expect(
      routeInbound(
        { ...event, text: "bare reply" },
        { bots, members: new Set(["a", "b"]), rosterKnown: true },
      ),
    ).toEqual([]);
    expect(
      routeInbound(
        { ...event, text: "bare reply" },
        {
          bots,
          members: new Set(["a", "c"]),
          rosterKnown: true,
          threadOwner: (_thread, id) => id === "b",
        },
      ),
    ).toEqual([]);
    expect(
      routeInbound(
        { ...event, text: "bare reply" },
        {
          bots,
          members: new Set(["a", "c"]),
          rosterKnown: true,
          noticeOwner: "b",
          threadOwner: (_thread, id) => id === "b",
        },
      ).map((target) => target.botId),
    ).toEqual(["b"]);
  });

  test("state store owns speaker, hop and alert state", () => {
    const db = openStateDb(":memory:");
    const store = new SlackStateStore(db, new MetaStore(db));
    store.setThreadSpeakers("1.1", ["U0BOT", "U0OTHER"]);
    expect(store.threadSpeakers("1.1")).toEqual(["U0BOT", "U0OTHER"]);
    store.setThreadSpeakers("1.1", ["pi"]);
    expect(store.threadSpeakers("1.1")).toEqual(["pi"]);
    expect(store.relayHopAllowed("1.1", "2.2").allowed).toBe(true);
    expect(store.hop("1.1")?.count).toBe(1);
    for (let index = 0; index < 59; index += 1)
      expect(store.relayHopAllowed("1.1", `${3 + index}.2`).allowed).toBe(true);
    const firstBlock = store.relayHopAllowed("1.1", "70.2");
    expect(firstBlock).toEqual({ allowed: false, firstBlock: true });
    expect(store.relayHopAllowed("1.1", "71.2")).toEqual({ allowed: false, firstBlock: false });
    store.resetRelayHops("1.1");
    expect(store.hop("1.1")).toBeNull();
    expect(store.alert("x")).toBeNull();
    store.setAlert("x", new Date(0).toISOString());
    expect(store.alert("x")).not.toBeNull();
  });

  test("status board aggregates concurrent turns and clears with active", async () => {
    const { workspace, calls } = fakeWorkspace();
    const board = new SlackStatusBoard(workspace as never);
    const ctx = { channel: "C1", thread: "1.0", botId: "pi" };
    const first = await board.start({ ...ctx, turnId: "turn-1" });
    const second = await board.start({ ...ctx, turnId: "turn-2" });
    expect(first).toEqual({ mode: "agent_session", messageId: "1.0", name: null });
    expect(second).not.toBeNull();
    const statusCalls = () =>
      calls
        .filter((call) => call.method === "agents.sessions.setStatus")
        .map((call) => call.params.status);
    expect(statusCalls()).toEqual(["processing", "processing"]);
    await board.finish({ ...ctx, turnId: "turn-1", progress: first });
    expect(statusCalls()).toEqual(["processing", "processing"]);
    await board.finish({ ...ctx, turnId: "turn-2", progress: second });
    expect(statusCalls()).toEqual(["processing", "processing", "active"]);
  });

  test("the production Slack DI graph resolves without a platform facade", async () => {
    const config = makeConfig();
    const core = createRelay({
      config: config as never,
      deps: { db: openStateDb(":memory:") },
    });
    expect(typeof core.startSlack).toBe("function");
    await core.shutdown();
  });
});
