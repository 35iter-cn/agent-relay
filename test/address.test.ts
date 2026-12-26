import test from "node:test";
import assert from "node:assert/strict";
import {
  addressKey,
  addressOf,
  addressOfJob,
  parseAddressKey,
} from "../src/adapters/persistence/address.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { addressBusy, conversationBusy, roundBusy } from "../src/adapters/persistence/queries.ts";
import { createRepositories } from "../src/adapters/persistence/repositories.ts";

const now = Date.now();

test("TC-ADDR1 addressOf prefers loop round over conversation", () => {
  assert.deepEqual(addressOf({ conversationId: 1, targetRoundId: 9 }), { loopRoundId: 9 });
  assert.deepEqual(addressOf({ conversationId: 2 }), { conversationId: 2 });
  assert.equal(addressOf({}), null);
  assert.equal(addressKey({ conversationId: 12 }), "c:12");
  assert.equal(addressKey({ loopRoundId: 34 }), "r:34");
  assert.deepEqual(parseAddressKey("c:12"), { conversationId: 12 });
  assert.deepEqual(parseAddressKey("r:34"), { loopRoundId: 34 });
  assert.equal(parseAddressKey("slack-1-pi"), null);
});

test("TC-ADDR2 addressOfJob reads memory fields", () => {
  assert.deepEqual(addressOfJob({ conversationId: 7, key: "slack-1-pi" }), { conversationId: 7 });
  assert.deepEqual(addressOfJob({ targetRoundId: 3, key: "intake-r1" }), { loopRoundId: 3 });
  assert.equal(addressOfJob({ key: "slack-1-pi" }), null);
});

test("TC-ADDR3 conversationBusy and roundBusy are the address busy checks", () => {
  const db = openStateDb(":memory:");
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run("1796633842.660939", "C0", "user", "hi", now, now);
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (1,?,?)").run("pi", now);
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run(
    "intake",
    "0 9 * * *",
    "armed",
    now,
  );

  const insertJob = (fields) => {
    const row = {
      conversation_id: null,
      target_loop_round_id: null,
      kind: "conversation",
      status: "running",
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
  };

  const running = insertJob({ conversation_id: 1, status: "running" });
  assert.equal(conversationBusy(db, 1), true);
  assert.equal(addressBusy(db, { conversationId: 1 }), true);
  assert.equal(addressBusy(db, { conversationId: 99 }), false);
  assert.equal(addressBusy(db, {}), false, "an address with no id names nothing to be busy on");
  assert.equal(addressBusy(null, { conversationId: 1 }), false);
  assert.equal(roundBusy(db, "not-a-round"), false);

  db.query("UPDATE jobs SET status = 'done' WHERE id = ?").run(running);
  assert.equal(conversationBusy(db, 1), false);

  const loopJob = insertJob({ kind: "loop", status: "running", conversation_id: null });
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    loopJob,
    "intake",
    1,
    now,
  );
  const roundId = db
    .query("SELECT id FROM loop_rounds WHERE loop_id = ? AND round = 1")
    .get("intake").id;
  assert.equal(roundBusy(db, roundId), true);
  assert.equal(addressBusy(db, { loopRoundId: roundId }), true);

  db.query("UPDATE jobs SET status = 'done' WHERE id = ?").run(loopJob);
  assert.equal(roundBusy(db, roundId), false);

  const follow = insertJob({
    kind: "scheduled",
    status: "running",
    target_loop_round_id: roundId,
    conversation_id: null,
  });
  assert.equal(roundBusy(db, roundId), true, "follow-up targeting the round also keeps it busy");
  db.query("UPDATE jobs SET status = 'cancelled' WHERE id = ?").run(follow);
  assert.equal(roundBusy(db, roundId), false);
});

test("TC-ADDR4 repositories project conversationId and targetRoundId onto jobs", () => {
  const db = openStateDb(":memory:");
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run("1796633842.660939", "C0", "user", "hi", now, now);
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (1,?,?)").run("pi", now);
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run(
    "intake",
    "0 9 * * *",
    "armed",
    now,
  );
  db.query(
    `INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text)
     VALUES (1,'conversation','done',?,?,?,'t','r')`,
  ).run(now, now, "d-conv");
  const convJobId = db.query("SELECT last_insert_rowid() AS id").get().id;
  db.query(
    `INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text)
     VALUES ('loop','done',?,?,?,'t','r')`,
  ).run(now, now, "d-loop");
  const loopJobId = db.query("SELECT last_insert_rowid() AS id").get().id;
  db.query("INSERT INTO loop_rounds (job_id,loop_id,round,started_at) VALUES (?,?,?,?)").run(
    loopJobId,
    "intake",
    2,
    now,
  );
  const roundId = db
    .query("SELECT id FROM loop_rounds WHERE loop_id = ? AND round = 2")
    .get("intake").id;
  db.query(
    `INSERT INTO jobs (target_loop_round_id,kind,status,created_at,updated_at,dedupe_id,text,root_text)
     VALUES (?,'scheduled','done',?,?,?,'t','r')`,
  ).run(roundId, now, now, "d-follow");
  const followId = db.query("SELECT last_insert_rowid() AS id").get().id;

  const repos = createRepositories(db);
  assert.equal(repos.jobs.get(convJobId).conversationId, 1);
  assert.equal(repos.jobs.get(convJobId).targetRoundId, null);
  assert.equal(repos.jobs.get(convJobId).key, "slack-1796633842660939-pi");
  assert.equal(repos.jobs.get(followId).targetRoundId, roundId);
  assert.equal(repos.jobs.get(followId).conversationId, null);
  assert.equal(repos.jobs.get(followId).key, "intake-r2");
});

test("TC-ADDR5 the row asking about its own address is not busy on itself", () => {
  const db = openStateDb(":memory:");
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run("1796633842.660939", "C0", "user", "hi", now, now);
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (1,?,?)").run("pi", now);
  db.query(
    "INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text) VALUES (1,'conversation','retrying',?,?,'d-1','t','r')",
  ).run(now, now);
  const id = db.query("SELECT id FROM jobs WHERE dedupe_id = 'd-1'").get().id;

  assert.equal(conversationBusy(db, 1), true);
  assert.equal(
    conversationBusy(db, 1, { excludeJobId: id }),
    false,
    "the retrying row must not block its own delivery",
  );
  assert.equal(addressBusy(db, { conversationId: 1 }, { excludeJobId: id }), false);
  assert.equal(conversationBusy(db, 1, { excludeJobId: 0 }), true);
  assert.equal(
    conversationBusy(db, 1, { excludeJobId: "nonsense" }),
    true,
    "an unusable id excludes nothing instead of dropping the guard",
  );

  // The DB itself only allows one non-terminal row: this constraint stacked with "retry asks itself" forms a deadlock ring.
  assert.throws(
    () =>
      db
        .query(
          "INSERT INTO jobs (conversation_id,kind,status,created_at,updated_at,dedupe_id,text,root_text) VALUES (1,'conversation','running',?,?,'d-2','t','r')",
        )
        .run(now, now),
    /UNIQUE constraint failed: jobs.conversation_id/,
  );
});
