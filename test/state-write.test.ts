import test from "node:test";
import assert from "node:assert/strict";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { createRepositories } from "../src/adapters/persistence/repositories.ts";

import {
  ensureConversation,
  ensureLoop,
  ensureThread,
  rememberConversation,
  rememberRound,
  saveJob,
  setJobAgentSession,
  touchLoop,
  touchThread,
} from "../src/adapters/persistence/write.ts";
import {
  agentSessionIdForConversation,
  latestAgentSessionIdForKey,
} from "../src/adapters/persistence/queries.ts";

const now = Date.now();

function fresh() {
  return openStateDb(":memory:");
}

test("TC-DB16 ensureThread is idempotent and backfills what the first writer did not know", () => {
  const db = fresh();
  const first = ensureThread(db, {
    threadTs: "1796633842.660939",
    channel: "C0",
    rootText: "hi",
    at: now,
  });
  const second = ensureThread(db, { threadTs: "1796633842.660939", channel: "C9", at: now + 1000 });
  assert.equal(second, first, "same ts returns the same row");
  const row = db.query("SELECT * FROM threads WHERE id = ?").get(first);
  assert.equal(row.channel, "C0", "an existing channel is not overwritten");
  assert.equal(row.root_text, "hi");
  assert.equal(db.query("SELECT count(*) c FROM threads").get().c, 1);

  const bare = ensureThread(db, { threadTs: "1796633842.660940", at: now });
  ensureThread(db, { threadTs: "1796633842.660940", channel: "C1", rootText: "later", at: now });
  const filled = db.query("SELECT channel, root_text FROM threads WHERE id = ?").get(bare);
  assert.equal(filled.channel, "C1", "a missing channel is filled on the next sighting");
  assert.equal(filled.root_text, "later");
});

test("TC-DB17 ensureConversation keeps one row per (thread, bot); the session home is the job row", () => {
  const db = fresh();
  const tid = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", at: now });
  const pi = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const again = ensureConversation(db, { threadId: tid, botId: "pi", at: now + 1 });
  assert.equal(again, pi);
  const other = ensureConversation(db, { threadId: tid, botId: "opencode", at: now });
  assert.notEqual(other, pi);

  db.query(
    "INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text) VALUES (?, 'conversation','answered', ?, ?, 'd-ses', 't', 'r')",
  ).run(pi, now, now);
  const jobId = db.query("SELECT last_insert_rowid() AS id").get().id;
  assert.equal(setJobAgentSession(db, jobId, "ses-a"), true);
  assert.equal(agentSessionIdForConversation(db, pi), "ses-a");
  assert.equal(agentSessionIdForConversation(db, other), null, "the other bot is unaffected");
  assert.equal(setJobAgentSession(db, jobId, null), true, "clearing the handle is also allowed");
  assert.equal(agentSessionIdForConversation(db, pi), null);
});

test("TC-DB18 touchThread only moves the clock forward", () => {
  const db = fresh();
  const tid = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", at: now });
  touchThread(db, tid, now + 5000);
  assert.equal(
    db.query("SELECT last_msg_at FROM threads WHERE id = ?").get(tid).last_msg_at,
    now + 5000,
  );
  touchThread(db, tid, now);
  assert.equal(
    db.query("SELECT last_msg_at FROM threads WHERE id = ?").get(tid).last_msg_at,
    now + 5000,
    "an older stamp never rewinds the clock",
  );
});

test("TC-DB20 a notice reply records the thread origin as notice", () => {
  const db = fresh();
  const job = {
    key: "slack-1796285886281549-pi",
    createdAt: new Date(now).toISOString(),
    inbound: { channel: "C0", rootText: "notice body" },
  };
  rememberConversation(db, job, { origin: "notice" });
  const row = db.query("SELECT origin, root_text FROM threads").get();
  assert.equal(row.origin, "notice");
  assert.equal(row.root_text, "notice body");
  // The second time hitting the same thread as a user also doesn't rewrite the origin
  rememberConversation(db, job, { origin: "user" });
  assert.equal(db.query("SELECT origin FROM threads").get().origin, "notice");
});

test("TC-DB21 saveJob writes the row and updates it in place", () => {
  const db = fresh();
  const tid = ensureThread(db, {
    threadTs: "1796633842.660939",
    channel: "C0",
    rootText: "hi",
    at: now,
  });
  const cid = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const job = {
    id: "job-7",
    kind: "conversation",
    status: "queued",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    inbound: {
      text: "hi",
      rootText: "hi",
      dedupeId: "pi:1",
      channel: "C0",
      thread: "1796633842.660939",
      botId: "pi",
      mentioned: ["grok"],
    },
  };
  assert.equal(saveJob(db, job, { conversationId: cid }), 7);
  let row = db.query("SELECT * FROM jobs WHERE id = 7").get();
  assert.equal(row.conversation_id, cid);
  assert.equal(row.status, "queued");
  assert.equal(row.dedupe_id, "pi:1");
  assert.equal(row.mentioned, '["grok"]');

  job.status = "done";
  job.answer = "reply";
  job.updatedAt = new Date(now + 5000).toISOString();
  saveJob(db, job, { conversationId: cid });
  row = db.query("SELECT * FROM jobs WHERE id = 7").get();
  assert.equal(row.status, "done");
  assert.equal(row.answer, "reply");
  assert.equal(db.query("SELECT count(*) c FROM jobs").get().c, 1, "upsert, not a second row");
});

test("TC-DB23 saveJob keeps an existing conversation when the update omits it, and reads ntc-/key fields", () => {
  const db = fresh();
  const tid = ensureThread(db, {
    threadTs: "1796285886.281549",
    channel: "C0",
    rootText: "notice",
    at: now,
  });
  const cid = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const job = {
    id: "job-9",
    key: "slack-1796285886281549-pi",
    kind: "conversation",
    status: "queued",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    noticeId: "ntc-12",
    inbound: { text: "reply to the notice", rootText: "notice", dedupeId: "d9", channel: "C0" },
  };
  saveJob(db, job, { conversationId: cid });
  let row = db.query("SELECT * FROM jobs WHERE id = 9").get();
  assert.equal(row.conversation_id, cid);
  assert.equal(row.notice_id, 12, "ntc-12 lands as the integer 12");
  assert.equal(row.bot_id, "pi", "the bot is filled in from the key suffix");

  // The terminal-state write doesn't carry conversationId: the foreign key must keep its original value, otherwise the CHECK blows up
  job.status = "done";
  job.answer = "ok";
  saveJob(db, job);
  row = db.query("SELECT * FROM jobs WHERE id = 9").get();
  assert.equal(row.conversation_id, cid);
  assert.equal(row.status, "done");
});

test("TC-DB25 the in-flight statuses are rows too", () => {
  const db = fresh();
  const tid = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", at: now });
  const cid = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const job = {
    id: "job-11",
    kind: "conversation",
    status: "running",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    inbound: { text: "t", rootText: "t", dedupeId: "d11", channel: "C0" },
  };
  saveJob(db, job, { conversationId: cid });
  for (const status of ["retrying", "answered"]) {
    job.status = status;
    saveJob(db, job);
    assert.equal(
      db.query("SELECT status FROM jobs WHERE id = 11").get().status,
      status,
      `${status} is a real kernel state and must be stored too`,
    );
  }
  job.status = "failed";
  saveJob(db, job);
  assert.equal(db.query("SELECT status FROM jobs WHERE id = 11").get().status, "failed");
});

test("TC-DB26 a round row is keyed by (loop, round) and points back at its job once", () => {
  const db = fresh();
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run(
    "intake-slack",
    "0 9 * * *",
    "armed",
    now,
  );
  const loopJob = (id) =>
    saveJob(db, {
      id,
      kind: "loop",
      status: "running",
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      inbound: { text: "r", rootText: "r", dedupeId: id },
    });
  loopJob("job-21");
  loopJob("job-22");
  const first = rememberRound(db, {
    loopId: "intake-slack",
    round: 5,
    jobId: "job-21",
    startedAt: now,
  });
  const again = rememberRound(db, {
    loopId: "intake-slack",
    round: 5,
    jobId: "job-21",
    startedAt: now + 1000,
  });
  assert.equal(again, first, "same round, same row");
  assert.equal(db.query("SELECT job_id FROM loop_rounds WHERE id = ?").get(first).job_id, 21);
  const other = rememberRound(db, {
    loopId: "intake-slack",
    round: 6,
    jobId: "job-22",
    startedAt: now,
  });
  assert.notEqual(other, first);
  assert.equal(db.query("SELECT count(*) c FROM loop_rounds").get().c, 2);
});

test("TC-DB34 setJobAgentSession updates only that job's harness handle", () => {
  const db = fresh();
  ensureLoop(db, { id: "intake-slack", cron: "0 9 * * *", state: "armed" }, now);
  const a = rememberRound(db, { loopId: "intake-slack", round: 1, startedAt: now });
  const b = rememberRound(db, { loopId: "intake-slack", round: 2, startedAt: now });
  const insertJob = (roundId, key) => {
    db.query(
      "INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text,key,target_loop_round_id) VALUES ('loop','running', ?, ?, ?, 't', 'r', ?, ?)",
    ).run(now, now, `d-${key}`, key, roundId);
    return db.query("SELECT last_insert_rowid() AS id").get().id;
  };
  const ja = insertJob(a, "intake-slack-r1");
  insertJob(b, "intake-slack-r2");
  assert.equal(setJobAgentSession(db, ja, "ses-round-1"), true);
  assert.equal(latestAgentSessionIdForKey(db, "intake-slack-r1"), "ses-round-1");
  assert.equal(
    latestAgentSessionIdForKey(db, "intake-slack-r2"),
    null,
    "the other round is unaffected",
  );
  assert.equal(setJobAgentSession(db, ja, null), true, "clearing the handle is also allowed");
});

test("TC-DB27 ensureLoop provides the parent row a round needs, without overwriting", () => {
  const db = fresh();
  const loop = { id: "intake-slack", cron: "0 9 * * *", state: "armed", title: "intake" };
  assert.equal(ensureLoop(db, loop, now), "intake-slack");
  assert.equal(db.query("SELECT title FROM loops WHERE id = 'intake-slack'").get().title, "intake");
  assert.equal(ensureLoop(db, { ...loop, title: "changed" }, now), "intake-slack");
  assert.equal(
    db.query("SELECT title FROM loops WHERE id = 'intake-slack'").get().title,
    "intake",
    "don't overwrite an existing row",
  );
  const round = rememberRound(db, {
    loopId: "intake-slack",
    round: 1,
    jobId: null,
    startedAt: now,
  });
  assert.ok(round, "the round can only be inserted after the parent row is filled in");
});

test("TC-DB28 a follow-up without a conversation lands on its target round, and the loop counter advances", () => {
  const db = fresh();
  ensureLoop(db, { id: "intake-slack", cron: "0 9 * * *", state: "armed" }, now);
  const loopJob = {
    id: "job-31",
    kind: "loop",
    status: "running",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    inbound: { text: "r", rootText: "r", dedupeId: "r1" },
  };
  saveJob(db, loopJob);
  const round = rememberRound(db, {
    loopId: "intake-slack",
    round: 2,
    jobId: "job-31",
    startedAt: now,
  });
  const followUp = {
    id: "job-32",
    kind: "scheduled",
    status: "queued",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    inbound: { text: "follow-up", rootText: "r", dedupeId: "f1", name: "follow-1" },
  };
  saveJob(db, followUp, { targetRoundId: round });
  const row = db
    .query("SELECT conversation_id, target_loop_round_id FROM jobs WHERE id = 32")
    .get();
  assert.equal(row.conversation_id, null);
  assert.equal(row.target_loop_round_id, round);

  touchLoop(db, { loopId: "intake-slack", round: 2, runId: "intake-slack-r2", at: now });
  const loopRow = db
    .query("SELECT last_round, last_run_id FROM loops WHERE id = 'intake-slack'")
    .get();
  assert.equal(loopRow.last_round, 2, "every round after ensureLoop must advance the count");
  assert.equal(loopRow.last_run_id, "intake-slack-r2");
});

test("TC-DB38 saveJob persists inbound attachments and load reads them back", () => {
  const db = fresh();
  const tid = ensureThread(db, {
    threadTs: "1796633842.660939",
    channel: "C0",
    rootText: "look at the image",
    at: now,
  });
  const cid = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const job = {
    id: "job-37",
    kind: "conversation",
    status: "queued",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    inbound: {
      text: "look at the image",
      rootText: "look at the image",
      dedupeId: "pi:37",
      channel: "C0",
      thread: "1796633842.660939",
      botId: "pi",
      attachments: [
        { kind: "image", path: "/tmp/uploads/a.png", name: "a.png", mime: "image/png" },
        { kind: "file", path: "/tmp/uploads/b.pdf", name: "b.pdf", mime: "application/pdf" },
      ],
    },
  };
  assert.equal(saveJob(db, job, { conversationId: cid }), 37);
  const rows = db
    .query("SELECT seq, kind, path, name FROM job_attachments WHERE job_id = 37 ORDER BY seq")
    .all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, "image");
  assert.equal(rows[0].path, "/tmp/uploads/a.png");
  assert.equal(rows[0].name, "a.png");
  assert.equal(rows[1].kind, "file");
  assert.equal(rows[1].name, "b.pdf");

  const restored = createRepositories(db).jobs.get("job-37");
  assert.deepEqual(
    restored.inbound.attachments.map((a) => ({ kind: a.kind, path: a.path, name: a.name })),
    [
      { kind: "image", path: "/tmp/uploads/a.png", name: "a.png" },
      { kind: "file", path: "/tmp/uploads/b.pdf", name: "b.pdf" },
    ],
  );

  // Storing again doesn't produce duplicate rows.
  saveJob(db, job, { conversationId: cid });
  assert.equal(db.query("SELECT count(*) c FROM job_attachments WHERE job_id = 37").get().c, 2);
});
