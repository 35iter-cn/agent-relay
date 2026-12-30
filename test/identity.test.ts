import test from "node:test";
import assert from "node:assert/strict";
import { resolveTurnIdentity } from "../src/adapters/cli/identity.ts";
import { identityForHarnessSession } from "../src/adapters/persistence/queries.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { ensureConversation, ensureThread } from "../src/adapters/persistence/write.ts";

test("TC-ID1 explicit AGENT_RELAY identity wins and does not touch PI_SESSION_ID lookup", () => {
  let asked = 0;
  const identity = resolveTurnIdentity({
    env: {
      AGENT_RELAY_CONVERSATION_ID: "42",
      AGENT_RELAY_LOOP_ROUND_ID: "7",
      AGENT_RELAY_CHANNEL: "C-EXPLICIT",
      AGENT_RELAY_THREAD: "T-EXPLICIT",
      AGENT_RELAY_BOT: "omp",
      PI_SESSION_ID: "omp-sess-ignored",
    },
    identity: {
      forHarnessSession() {
        asked += 1;
        return null;
      },
    },
  });
  assert.deepEqual(identity, {
    conversationId: 42,
    loopRoundId: 7,
    channel: "C-EXPLICIT",
    thread: "T-EXPLICIT",
    botId: "omp",
  });
  assert.equal(asked, 0);
});

test("TC-ID2 PI_SESSION_ID resolves a pooled turn identity and fills missing channel/thread/bot", () => {
  const seen = [];
  const identity = resolveTurnIdentity({
    env: { PI_SESSION_ID: "omp-sess-1", AGENT_RELAY_CHANNEL: "" },
    identity: {
      forHarnessSession(sessionId) {
        seen.push(sessionId);
        return {
          conversationId: 9,
          loopRoundId: null,
          channel: "C-RESOLVED",
          thread: "T-RESOLVED",
          botId: "omp",
        };
      },
    },
  });
  assert.deepEqual(seen, ["omp-sess-1"]);
  assert.deepEqual(identity, {
    conversationId: 9,
    loopRoundId: null,
    channel: "C-RESOLVED",
    thread: "T-RESOLVED",
    botId: "omp",
  });
});

test("TC-ID3 unresolved PI_SESSION_ID yields no identity instead of throwing", () => {
  const identity = resolveTurnIdentity({
    env: { PI_SESSION_ID: "missing-session" },
    identity: { forHarnessSession: () => null },
  });
  assert.deepEqual(identity, {
    conversationId: null,
    loopRoundId: null,
    channel: "",
    thread: "",
    botId: "",
  });
});

test("TC-ID4 persisted omp session resolves conversation, channel, thread, and bot", () => {
  const db = openStateDb(":memory:");
  const threadId = ensureThread(db, {
    threadTs: "1796633842.660939",
    channel: "C-THREAD",
    rootText: "hi",
    at: 1,
  });
  const conversationId = ensureConversation(db, { threadId, botId: "omp", at: 1 });
  db.query(
    `INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text,key,agent_session_id)
     VALUES (?, 'conversation', 'done', ?, ?, ?, '', '', ?, ?)`,
  ).run(conversationId, 1, 1, "d-conv", "slack-thread-omp", "omp-sess-conv");
  assert.deepEqual(identityForHarnessSession(db, "omp-sess-conv"), {
    conversationId,
    loopRoundId: null,
    channel: "C-THREAD",
    thread: "1796633842.660939",
    botId: "omp",
  });
});

test("TC-ID5 persisted omp session inside a loop round resolves the round and loop bot", () => {
  const db = openStateDb(":memory:");
  db.query("INSERT INTO loops (id,cron,state,created_at,bot_id) VALUES (?,?,?,?,?)").run(
    "intake-slack",
    "0 9 * * *",
    "armed",
    1,
    "omp",
  );
  const jobId = Number(
    db
      .query(
        `INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text,key,agent_session_id)
         VALUES ('loop','done',?,?,?,?,?,?,?)`,
      )
      .run(1, 1, "intake-slack-r1", "", "", "intake-slack-r1", "omp-sess-loop").lastInsertRowid,
  );
  const roundId = Number(
    db
      .query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)")
      .run(jobId, "intake-slack", 1, 1).lastInsertRowid,
  );
  const resolved = identityForHarnessSession(db, "omp-sess-loop");
  assert.equal(resolved?.loopRoundId, roundId);
  assert.equal(resolved?.conversationId, null);
  assert.equal(resolved?.botId, "omp");
});

test("TC-ID6 the latest job for a session id wins over an older row", () => {
  const db = openStateDb(":memory:");
  const t1 = ensureThread(db, { threadTs: "1.1", channel: "C1", at: 1 });
  const c1 = ensureConversation(db, { threadId: t1, botId: "pi", at: 1 });
  const t2 = ensureThread(db, { threadTs: "2.2", channel: "C2", at: 2 });
  const c2 = ensureConversation(db, { threadId: t2, botId: "omp", at: 2 });
  for (const [cid, dedupe, at] of [
    [c1, "old", 1],
    [c2, "new", 2],
  ]) {
    db.query(
      `INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text,key,agent_session_id)
       VALUES (?, 'conversation', 'done', ?, ?, ?, '', '', ?, 'omp-sess-shared')`,
    ).run(cid, at, at, dedupe, `k-${dedupe}`);
  }
  const resolved = identityForHarnessSession(db, "omp-sess-shared");
  assert.equal(resolved?.conversationId, c2);
  assert.equal(resolved?.channel, "C2");
  assert.equal(resolved?.botId, "omp");
});
