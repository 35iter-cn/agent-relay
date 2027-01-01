import test from "node:test";
import assert from "node:assert/strict";
import { HARNESS_SESSION_ENV_KEYS, resolveTurnIdentity } from "../src/adapters/cli/identity.ts";
import { identityForHarnessSession } from "../src/adapters/persistence/queries.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { ensureConversation, ensureThread } from "../src/adapters/persistence/write.ts";

test("TC-ID1 legacy AGENT_RELAY identity env is ignored; a harness session id resolves the turn", () => {
  let asked = 0;
  const identity = resolveTurnIdentity({
    env: {
      AGENT_RELAY_CONVERSATION_ID: "42",
      AGENT_RELAY_LOOP_ROUND_ID: "7",
      AGENT_RELAY_CHANNEL: "C-EXPLICIT",
      AGENT_RELAY_THREAD: "T-EXPLICIT",
      AGENT_RELAY_BOT: "omp",
      PI_SESSION_ID: "omp-sess-1",
    },
    identity: {
      forHarnessSession(sessionId) {
        asked += 1;
        assert.equal(sessionId, "omp-sess-1");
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
  assert.deepEqual(identity, {
    conversationId: 9,
    loopRoundId: null,
    channel: "C-RESOLVED",
    thread: "T-RESOLVED",
    botId: "omp",
    source: "PI_SESSION_ID",
    ambiguous: false,
  });
  assert.equal(asked, 1);
  const legacyOnly = resolveTurnIdentity({
    env: {
      AGENT_RELAY_CONVERSATION_ID: "42",
      AGENT_RELAY_LOOP_ROUND_ID: "7",
      AGENT_RELAY_CHANNEL: "C-EXPLICIT",
      AGENT_RELAY_THREAD: "T-EXPLICIT",
      AGENT_RELAY_BOT: "omp",
    },
    identity: { forHarnessSession: () => null },
  });
  assert.equal(legacyOnly.conversationId, null);
  assert.equal(legacyOnly.loopRoundId, null);
  assert.equal(legacyOnly.source, null);
});

test("TC-ID2 PI_SESSION_ID resolves a pooled turn identity and fills missing channel/thread/bot", () => {
  const seen = [];
  const identity = resolveTurnIdentity({
    env: { PI_SESSION_ID: "omp-sess-1" },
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
    source: "PI_SESSION_ID",
    ambiguous: false,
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
    source: null,
    ambiguous: false,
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

test("TC-ID6 a session id claimed by two conversations is refused as ambiguous", () => {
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
  assert.deepEqual(identityForHarnessSession(db, "omp-sess-shared"), {
    conversationId: null,
    loopRoundId: null,
    channel: null,
    thread: null,
    botId: null,
    ambiguous: true,
  });
  const identity = resolveTurnIdentity({
    env: { CODEX_SESSION_ID: "omp-sess-shared" },
    identity: { forHarnessSession: (sessionId) => identityForHarnessSession(db, sessionId) },
  });
  assert.equal(identity.ambiguous, true);
  assert.equal(identity.source, "CODEX_SESSION_ID");
  assert.equal(identity.conversationId, null);
});

test("TC-ID7 every harness session env key resolves its own turn", () => {
  const keys = [...HARNESS_SESSION_ENV_KEYS];
  assert.deepEqual(keys, [
    "PI_SESSION_ID",
    "CODEX_SESSION_ID",
    "CLAUDE_CODE_SESSION_ID",
    "GROK_SESSION_ID",
    "OPENCODE_SESSION_ID",
  ]);
  for (const [index, key] of keys.entries()) {
    const identity = resolveTurnIdentity({
      env: { [key]: `sess-${index}` },
      identity: {
        forHarnessSession(sessionId) {
          assert.equal(sessionId, `sess-${index}`);
          return {
            conversationId: 100 + index,
            loopRoundId: null,
            channel: `C${index}`,
            thread: `T${index}`,
            botId: "codex",
          };
        },
      },
    });
    assert.equal(identity.conversationId, 100 + index, key);
    assert.equal(identity.source, key);
    assert.equal(identity.ambiguous, false);
  }
});

test("TC-ID8 conflicting harness session env targets are refused as ambiguous", () => {
  const callers = [];
  const identity = resolveTurnIdentity({
    env: { CODEX_SESSION_ID: "sess-a", PI_SESSION_ID: "sess-b" },
    identity: {
      forHarnessSession(sessionId) {
        callers.push(sessionId);
        return {
          conversationId: sessionId === "sess-a" ? 1 : 2,
          loopRoundId: null,
          channel: "C1",
          thread: "T1",
          botId: "codex",
        };
      },
    },
  });
  assert.deepEqual(callers, ["sess-b", "sess-a"]);
  assert.equal(identity.ambiguous, true);
  assert.equal(identity.conversationId, null);
  assert.equal(identity.source, "PI_SESSION_ID,CODEX_SESSION_ID");
});
