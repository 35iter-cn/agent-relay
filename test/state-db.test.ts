import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  applyMigrations,
  openStateDb,
  schemaVersion,
  migrationNumber,
  MIGRATIONS_DIR,
} from "../src/infra/sqlite/db.ts";

const DAY = 86_400_000;

/** A fresh in-memory database with 001 applied; nothing else. */
function fresh() {
  const db = openStateDb(":memory:");
  const loop = db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)");
  loop.run("intake-slack", "0 9 * * *", "armed", Date.now());
  return db;
}

function thread(db, ts = "1796633842.660939") {
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run(ts, "C0", "user", "hi", Date.now(), Date.now());
  return db.query("SELECT id FROM threads WHERE thread_ts = ?").get(ts).id;
}

function conversation(db, threadId, bot = "pi") {
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(
    threadId,
    bot,
    Date.now(),
  );
  return db
    .query("SELECT id FROM conversations WHERE thread_id = ? AND bot_id = ?")
    .get(threadId, bot).id;
}

function job(db, fields) {
  const row = {
    conversation_id: null,
    kind: "conversation",
    status: "done",
    created_at: Date.now(),
    updated_at: Date.now(),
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

test("TC-DB1 001 applies once and is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-db-"));
  const file = join(dir, "relay-slack.db");
  const first = openStateDb(file);
  assert.equal(schemaVersion(first), 10);
  const tables = first
    .query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((r) => r.name);
  for (const table of [
    "meta",
    "restart",
    "alert_mutes",
    "notices",
    "loops",
    "threads",
    "conversations",
    "jobs",
    "loop_rounds",
    "job_runtime",
    "job_attachments",
    "job_parts",
    "job_receipts",
    "job_steers",
    "thread_speakers",
    "loop_round_stamps",
    "thread_relay_hops",
    "souls",
  ]) {
    assert.ok(tables.includes(table), `missing table ${table}`);
  }
  first.close();
  const second = openStateDb(file);
  assert.equal(schemaVersion(second), 10, "reopening must not re-run a migration");
  assert.equal(second.query("SELECT count(*) c FROM loops").get().c, 0);
});

test("TC-DB2 a conversation has at most one running turn; a round has at most one follow-up", () => {
  const db = fresh();
  const cid = conversation(db, thread(db));
  job(db, { conversation_id: cid, status: "running" });
  assert.throws(
    () => job(db, { conversation_id: cid, status: "running" }),
    /UNIQUE constraint failed/,
    "second running turn in the same conversation must be refused",
  );
  job(db, { conversation_id: cid, status: "queued" });

  const loopJob = job(db, { kind: "loop", status: "running" });
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    loopJob,
    "intake-slack",
    7,
    Date.now(),
  );
  const round = db
    .query("SELECT id FROM loop_rounds WHERE loop_id = 'intake-slack' AND round = 7")
    .get().id;
  const other = conversation(db, thread(db, "1796633842.660940"), "opencode");
  job(db, {
    kind: "scheduled",
    conversation_id: other,
    status: "running",
    target_loop_round_id: round,
  });
  const third = conversation(db, thread(db, "1796633842.660941"), "grok");
  assert.throws(
    () =>
      job(db, {
        kind: "scheduled",
        conversation_id: third,
        status: "running",
        target_loop_round_id: round,
      }),
    /UNIQUE constraint failed: jobs.target_loop_round_id/,
    "two follow-ups for the same round must not run at once",
  );
});

test("TC-DB3 a thread carries one conversation per bot", () => {
  const db = fresh();
  const tid = thread(db);
  conversation(db, tid, "pi");
  conversation(db, tid, "opencode");
  assert.throws(() => conversation(db, tid, "pi"), /UNIQUE constraint failed/);
  assert.equal(db.query("SELECT count(*) c FROM conversations").get().c, 2);
});

test("TC-DB4 loop rounds survive their job and only go when nothing points at them", () => {
  const db = fresh();
  const now = Date.now();
  const loopJob = job(db, {
    kind: "loop",
    status: "done",
    created_at: now - 40 * DAY,
    updated_at: now - 40 * DAY,
    key: "intake-slack-r3",
    agent_session_id: "ses-x",
  });
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    loopJob,
    "intake-slack",
    3,
    now - 40 * DAY,
  );
  const round = db.query("SELECT id FROM loop_rounds WHERE round = 3").get().id;
  job(db, {
    kind: "scheduled",
    status: "done",
    conversation_id: conversation(db, thread(db)),
    target_loop_round_id: round,
    created_at: now - 2 * DAY,
    updated_at: now - 2 * DAY,
  });

  const prune = [
    "DELETE FROM jobs WHERE status IN ('done','failed','cancelled','interrupted') AND updated_at < ?",
    "DELETE FROM jobs WHERE status IN ('done','failed','cancelled','interrupted') AND id NOT IN (SELECT id FROM jobs ORDER BY updated_at DESC LIMIT 2000)",
    "DELETE FROM loop_rounds WHERE job_id IS NULL AND NOT EXISTS (SELECT 1 FROM jobs WHERE target_loop_round_id = loop_rounds.id)",
  ];
  for (const sql of prune) db.query(sql).run(now - 30 * DAY);

  const kept = db.query("SELECT job_id FROM loop_rounds WHERE id = ?").get(round);
  assert.equal(kept.job_id, null, "the round outlives its job");
  assert.equal(
    db
      .query(
        "SELECT agent_session_id s FROM jobs WHERE key = 'intake-slack-r3' AND agent_session_id IS NOT NULL ORDER BY id DESC LIMIT 1",
      )
      .get()?.s ?? null,
    null,
    "single home: the handle went cold together with the pruned job row",
  );
  assert.equal(
    db.query("SELECT count(*) c FROM jobs WHERE target_loop_round_id = ?").get(round).c,
    1,
    "the finished-but-recent follow-up survives",
  );
});

test("TC-DB5 a finished follow-up releases the round, prune then removes both", () => {
  const db = fresh();
  const now = Date.now();
  const loopJob = job(db, { kind: "loop", status: "done", updated_at: now - 40 * DAY });
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    loopJob,
    "intake-slack",
    4,
    now - 40 * DAY,
  );
  const round = db.query("SELECT id FROM loop_rounds WHERE round = 4").get().id;
  job(db, {
    kind: "scheduled",
    status: "done",
    target_loop_round_id: round,
    updated_at: now - 40 * DAY,
  });
  const prune = [
    "DELETE FROM jobs WHERE status IN ('done','failed','cancelled','interrupted') AND updated_at < ?",
    "DELETE FROM jobs WHERE status IN ('done','failed','cancelled','interrupted') AND id NOT IN (SELECT id FROM jobs ORDER BY updated_at DESC LIMIT 2000)",
    "DELETE FROM loop_rounds WHERE job_id IS NULL AND NOT EXISTS (SELECT 1 FROM jobs WHERE target_loop_round_id = loop_rounds.id)",
  ];
  for (const sql of prune) db.query(sql).run(now - 30 * DAY);
  assert.equal(db.query("SELECT count(*) c FROM jobs").get().c, 0);
  assert.equal(db.query("SELECT count(*) c FROM loop_rounds").get().c, 0);
});

test("TC-DB6 migration numbering ignores anything but numbered sql", () => {
  assert.equal(migrationNumber("001-initial.sql"), 1);
  assert.equal(migrationNumber("012-add-prompt.sql"), 12);
  assert.equal(migrationNumber("README.md"), null);
  assert.equal(migrationNumber("001-initial.SQL"), null);
});

test("TC-DB7 a still-scheduled follow-up keeps its round even when the cap evicts the loop job", () => {
  const db = fresh();
  const now = Date.now();
  // 2500 younger terminal jobs push the loop job out of the 2000-row window
  db.exec("BEGIN");
  for (let i = 0; i < 2500; i += 1) {
    job(db, {
      kind: "conversation",
      status: "done",
      conversation_id: conversation(db, thread(db, `17966338${String(i).padStart(8, "0")}`)),
      updated_at: now - DAY,
      created_at: now - DAY,
    });
  }
  db.exec("COMMIT");
  const loopJob = job(db, { kind: "loop", status: "done", updated_at: now - 2 * DAY });
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    loopJob,
    "intake-slack",
    9,
    now - 2 * DAY,
  );
  const round = db.query("SELECT id FROM loop_rounds WHERE round = 9").get().id;
  // The follow-up hasn't run: scheduled, pointing to this round
  const followUp = job(db, {
    kind: "scheduled",
    status: "scheduled",
    target_loop_round_id: round,
    due_at: now + 10 * DAY,
  });
  const prune = [
    "DELETE FROM jobs WHERE status IN ('done','failed','cancelled','interrupted') AND updated_at < ?",
    "DELETE FROM jobs WHERE status IN ('done','failed','cancelled','interrupted') AND id NOT IN (SELECT id FROM jobs ORDER BY updated_at DESC LIMIT 2000)",
    "DELETE FROM loop_rounds WHERE job_id IS NULL AND NOT EXISTS (SELECT 1 FROM jobs WHERE target_loop_round_id = loop_rounds.id)",
  ];
  for (const sql of prune) db.query(sql).run(now - 30 * DAY);
  assert.equal(
    db.query("SELECT count(*) c FROM jobs WHERE id = ?").get(followUp).c,
    1,
    "the scheduled follow-up is not evicted by the cap",
  );
  const kept = db.query("SELECT job_id FROM loop_rounds WHERE id = ?").get(round);
  assert.equal(kept?.job_id ?? null, null, "the loop job itself was evicted");
  assert.equal(
    db.query("SELECT count(*) c FROM loop_rounds WHERE id = ?").get(round).c,
    1,
    "the round stays for the follow-up",
  );
});

test("TC-DB39 rebuilding jobs in 005 keeps every child row and loop round link of a version-4 database", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-db-"));
  const upTo4 = join(root, "migrations");
  mkdirSync(upTo4);
  for (const name of readdirSync(MIGRATIONS_DIR)) {
    const number = migrationNumber(name);
    if (number !== null && number <= 4) copyFileSync(join(MIGRATIONS_DIR, name), join(upTo4, name));
  }
  const db = openStateDb(join(root, "relay-slack.db"), { migrationsDir: upTo4 });
  assert.equal(schemaVersion(db), 4);
  const now = Date.now();
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run(
    "intake-slack",
    "0 9 * * *",
    "armed",
    now,
  );
  const conv = conversation(db, thread(db));
  const turn = job(db, { conversation_id: conv, status: "running" });
  const loopJob = job(db, { kind: "loop", status: "done" });
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    loopJob,
    "intake-slack",
    1,
    now,
  );
  db.query("INSERT INTO job_runtime (job_id,instance_id) VALUES (?,?)").run(turn, "i-1");
  db.query("INSERT INTO job_attachments (job_id,seq,path) VALUES (?,?,?)").run(
    turn,
    0,
    "/tmp/a.png",
  );
  db.query("INSERT INTO job_parts (job_id,seq,message_id) VALUES (?,?,?)").run(
    turn,
    0,
    "1796633842.000001",
  );
  db.query("INSERT INTO job_parts (job_id,seq,message_id) VALUES (?,?,?)").run(
    turn,
    1,
    "1796633842.000002",
  );
  db.query("INSERT INTO job_receipts (job_id,seq) VALUES (?,?)").run(turn, 0);
  db.query("INSERT INTO job_steers (job_id,seq,text) VALUES (?,?,?)").run(turn, 0, "steer");

  assert.equal(applyMigrations(db), 10);

  const count = (table) => db.query(`SELECT count(*) c FROM ${table}`).get().c;
  assert.equal(count("job_runtime"), 1);
  assert.equal(count("job_attachments"), 1);
  assert.equal(count("job_parts"), 2);
  assert.equal(count("job_receipts"), 1);
  assert.equal(count("job_steers"), 1);
  assert.equal(db.query("SELECT job_id FROM loop_rounds WHERE round = 1").get().job_id, loopJob);
  assert.equal(
    db.query("SELECT key FROM jobs WHERE id = ?").get(turn).key,
    `slack-1796633842660939-pi`,
  );
  assert.equal(
    db.query("PRAGMA foreign_keys").get().foreign_keys,
    1,
    "the connection keeps foreign keys on after migrating",
  );
  assert.equal(db.query("PRAGMA foreign_key_check").all().length, 0);
});

test("TC-DB40 006 drops the round budget columns and keeps every job and runtime row of a version-5 database", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-db-"));
  const upTo5 = join(root, "migrations");
  mkdirSync(upTo5);
  for (const name of readdirSync(MIGRATIONS_DIR)) {
    const number = migrationNumber(name);
    if (number !== null && number <= 5) copyFileSync(join(MIGRATIONS_DIR, name), join(upTo5, name));
  }
  const db = openStateDb(join(root, "relay-slack.db"), { migrationsDir: upTo5 });
  assert.equal(schemaVersion(db), 5);
  const conv = conversation(db, thread(db));
  const turn = job(db, { conversation_id: conv, status: "running", budget_ms: 45 * 60_000 });
  db.query(
    "INSERT INTO job_runtime (job_id,instance_id,budget_ms,budget_noticed_at,budget_graced_at,budget_ends_at,budget_ended_at,loop_notice_count) VALUES (?,?,?,?,?,?,?,?)",
  ).run(turn, "i-1", 45 * 60_000, 1, 2, 3, 4, 2);
  db.query("INSERT INTO job_parts (job_id,seq,message_id) VALUES (?,?,?)").run(
    turn,
    0,
    "1796633842.000001",
  );

  assert.equal(applyMigrations(db), 10);

  const columns = (table) =>
    db
      .query(`PRAGMA table_info(${table})`)
      .all()
      .map((column) => column.name);
  for (const table of ["jobs", "job_runtime"]) {
    assert.deepEqual(
      columns(table).filter((name) => name.startsWith("budget_")),
      [],
      `${table} keeps no budget column`,
    );
  }
  assert.equal(db.query("SELECT status FROM jobs WHERE id = ?").get(turn).status, "running");
  assert.deepEqual(
    db.query("SELECT instance_id, loop_notice_count FROM job_runtime WHERE job_id = ?").get(turn),
    { instance_id: "i-1", loop_notice_count: 2 },
  );
  assert.equal(db.query("SELECT count(*) c FROM job_parts WHERE job_id = ?").get(turn).c, 1);
  assert.equal(db.query("PRAGMA foreign_key_check").all().length, 0);
});
