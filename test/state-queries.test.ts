import test from "node:test";
import assert from "node:assert/strict";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import {
  conversationFor,
  jobById,
  lastTurnEndedAt,
  nameTaken,
  openRoundJob,
  parseRoundKey,
  queuedJobs,
  roundFor,
} from "../src/adapters/persistence/queries.ts";
import { agentSessionIdForConversation } from "../src/adapters/persistence/queries.ts";

const now = Date.now();

function fresh() {
  const db = openStateDb(":memory:");
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run(
    "intake-slack",
    "0 9 * * *",
    "armed",
    now,
  );
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run("1796633842.660939", "C0", "user", "hi", now, now);
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (1,?,?)").run("pi", now);
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (1,?,?)").run(
    "opencode",
    now,
  );
  return db;
}

function job(db, fields) {
  const row = {
    conversation_id: null,
    kind: "conversation",
    status: "done",
    created_at: now,
    updated_at: now,
    dedupe_id: `d-${Math.random()}`,
    text: "t",
    root_text: "r",
    ...fields,
  };
  const keys = Object.keys(row);
  db.query(`INSERT INTO jobs (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(
    ...keys.map((k) => row[k]),
  );
  return db.query("SELECT last_insert_rowid() AS id").get().id;
}

test("TC-DB10 conversations resolve by (thread, bot), not by a string key", () => {
  const db = fresh();
  const pi = conversationFor(db, "1796633842.660939", "pi");
  const opencode = conversationFor(db, "1796633842.660939", "opencode");
  assert.ok(pi && opencode, "both bots resolve their own row");
  assert.notEqual(pi.id, opencode.id);
  job(db, { conversation_id: pi.id, status: "answered", agent_session_id: "ses-a" });
  assert.equal(agentSessionIdForConversation(db, pi.id), "ses-a");
  assert.equal(agentSessionIdForConversation(db, opencode.id), null, "the other bot is unaffected");
  assert.equal(conversationFor(db, "1796633842.660939", "grok"), null);
  assert.equal(conversationFor(db, "1700000000.000000", "pi"), null);
});

test("TC-DB36 the idle clock is the last finished turn, and never the row asking", () => {
  const db = fresh();
  const conv = conversationFor(db, "1796633842.660939", "pi").id;
  assert.equal(
    lastTurnEndedAt(db, conv),
    null,
    "If there's no round in a terminal state, there's no end time for the last round",
  );
  const ended = job(db, { conversation_id: conv, status: "done", updated_at: now - 40 * 60_000 });
  assert.equal(lastTurnEndedAt(db, conv), now - 40 * 60_000);
  job(db, { conversation_id: conv, status: "running", updated_at: now });
  assert.equal(
    lastTurnEndedAt(db, conv),
    now - 40 * 60_000,
    "A round still running doesn't count as ended",
  );
  assert.equal(
    lastTurnEndedAt(db, conv, { excludeJobId: ended }),
    null,
    "After excluding that row, there's no last round",
  );
});

test("TC-DB11 openRoundJob asks the job's status, not whether the round exists", () => {
  const db = fresh();
  const running = job(db, { kind: "loop", status: "running" });
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    running,
    "intake-slack",
    7,
    now,
  );
  assert.equal(openRoundJob(db, "intake-slack-r7").id, running);

  db.query("UPDATE jobs SET status = 'done' WHERE id = ?").run(running);
  assert.equal(openRoundJob(db, "intake-slack-r7"), null, "a finished round is not an open one");

  // round outlives job: after job is cleaned up, job_id is nulled; it must never be treated as still running
  db.query("DELETE FROM jobs WHERE id = ?").run(running);
  assert.equal(openRoundJob(db, "intake-slack-r7"), null);

  assert.equal(openRoundJob(db, "not-a-round"), null);
  assert.deepEqual(parseRoundKey("intake-slack-r12"), { loopId: "intake-slack", round: 12 });
});

test("TC-DB12 queue order is last enqueue, and a deferred job goes to the tail", () => {
  const db = fresh();
  const first = job(db, {
    status: "queued",
    conversation_id: 1,
    dedupe_id: "a",
    updated_at: now - 3000,
  });
  const second = job(db, {
    status: "queued",
    conversation_id: 2,
    dedupe_id: "b",
    updated_at: now - 2000,
  });
  const retry = job(db, {
    status: "queued",
    conversation_id: 1,
    dedupe_id: "c",
    updated_at: now - 1000,
    retry_at: now + 60_000,
  });

  assert.deepEqual(
    queuedJobs(db, now).map((row) => row.id),
    [first, second],
    "retry_at in the future keeps a row out",
  );
  db.query("UPDATE jobs SET retry_at = NULL, updated_at = ? WHERE id = ?").run(now, retry);
  assert.deepEqual(
    queuedJobs(db, now).map((row) => row.id),
    [first, second, retry],
    "re-enqueue moves it behind newer rows",
  );
});

test("TC-DB13 names are unique while the job is retained", () => {
  const db = fresh();
  job(db, { status: "done", conversation_id: 1, name: "sentry-recheck-1" });
  assert.equal(nameTaken(db, "sentry-recheck-1"), true);
  assert.equal(nameTaken(db, "never-used"), false);
  db.query("DELETE FROM jobs").run();
  assert.equal(nameTaken(db, "sentry-recheck-1"), false, "the window ends with the job row");
});

test("TC-DB14 jobById and roundFor answer single rows", () => {
  const db = fresh();
  const id = job(db, { status: "running", conversation_id: 1 });
  assert.equal(jobById(db, id).id, id);
  assert.equal(jobById(db, id + 100), null);
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    id,
    "intake-slack",
    3,
    now,
  );
  assert.equal(roundFor(db, "intake-slack", 3).job_id, id);
  assert.equal(roundFor(db, "intake-slack", 4), null);
});

test("TC-DB15 a queued turn can hold its settled wait before any runtime row exists", () => {
  const db = fresh();
  const id = job(db, { status: "queued", conversation_id: 1, dedupe_id: "w", wait_for: "settled" });
  const row = jobById(db, id);
  assert.equal(
    row.wait_for,
    "settled",
    "drainInbox must see the wait while the turn is still queued",
  );
  assert.equal(
    db.query("SELECT count(*) c FROM job_runtime WHERE job_id = ?").get(id).c,
    0,
    "no runtime row yet",
  );
  db.query("UPDATE jobs SET wait_logged_at = ? WHERE id = ?").run(now, id);
  assert.equal(
    jobById(db, id).wait_logged_at,
    now,
    "the wait-log stamp lives on the queued row too",
  );
});
