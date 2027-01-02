import { describe, expect, test } from "bun:test";
import { AcceptInbound } from "../src/application/usecases/turns/intake.ts";

function inbound() {
  return {
    key: "slack-1-codex",
    session: "conversation-1",
    botId: "codex",
    dedupeId: "codex:2",
    messageId: "2",
    authorId: "U1",
    authorBotId: null,
    authorUsername: "hao",
    authorType: "human",
    relayed: false,
    mentioned: [],
    text: "follow up",
    channel: "C1",
    rootText: "follow up",
    thread: "1",
    replyTo: "1",
    replyIds: ["1"],
    attachments: [],
  };
}

describe("notice reply turns", () => {
  test("start the posting bot's Agent status like normal human turns", async () => {
    const started: unknown[] = [];
    const turn = { id: "turn-1", state: { id: "turn-1" } };
    const accept = new AcceptInbound(
      {
        byDedupe: () => null,
        create: () => turn,
      } as never,
      { requestDrain: () => {} } as never,
      {} as never,
      {
        ensure: () => ({ id: 7 }),
        byId: () => ({ id: 7, state: { threadTs: "1" } }),
      } as never,
      {
        match: () => ({
          id: "ntc-1754",
          messageId: "1",
          text: "loop notice",
          botId: "codex",
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        start: (state: unknown) => {
          started.push(state);
          return Promise.resolve();
        },
        clear: () => Promise.resolve(),
      } as never,
      {} as never,
      (() => ({ text: "", images: [] })) as never,
      () => {},
    );
    expect(await accept.execute(inbound())).toBe("accepted");
    expect(started).toEqual([turn]);
  });
});
