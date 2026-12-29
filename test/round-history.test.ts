import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  applyMigrations,
  openStateDb,
  MIGRATIONS_DIR,
  migrationNumber,
} from "../src/infra/sqlite/db.ts";
import {
  createRoundHistoryRepository,
  importLegacyLedger,
} from "../src/adapters/persistence/round-history.ts";

function fresh() {
  return openStateDb(":memory:");
}

test("TC-RH1 ledger backfill is idempotent, equivalent, and catches late appends", () => {
  const dir = mkdtempSync(join(tmpdir(), "rh-backfill-"));
  const ledgerDir = join(dir, "loops");
  mkdirSync(ledgerDir);
  const lines = [
    JSON.stringify({
      runId: "loop-a-r1",
      at: "2026-11-06T00:00:00.000Z",
      loopId: "loop-a",
      round: 1,
      trigger: "tick",
      outcome: "ok",
      jobId: "job-7",
      key: "loop-a-r1",
      bot: "pi",
      messageId: "m1",
      output: "first",
      lateMs: 12,
    }),
    JSON.stringify({
      runId: "loop-a-r2",
      at: "2026-11-06T00:30:00.000Z",
      loopId: "loop-a",
      round: 2,
      trigger: "manual",
      outcome: "failed",
      error: "no-message-id",
      jobId: "job-8",
      key: "loop-a-r2",
      output: "second",
    }),
  ];
  writeFileSync(join(ledgerDir, "loop-a.jsonl"), `${lines.join("\n")}\n`);

  const db = fresh();
  importLegacyLedger(db, ledgerDir);
  // Second pass rescans and upserts by the unique run_id — no duplicates appear.
  importLegacyLedger(db, ledgerDir);
  assert.equal(db.query("SELECT count(*) c FROM round_history").get().c, 2);

  const repo = createRoundHistoryRepository(db);
  const first = repo.findRound("loop-a-r1");
  assert.ok(first);
  assert.equal(first.runId, "loop-a-r1");
  assert.equal(Date.parse(String(first.at)), Date.parse("2026-11-06T00:00:00.000Z"));
  assert.equal(first.trigger, "tick");
  assert.equal(first.outcome, "ok");
  assert.equal(first.jobId, "job-7");
  assert.equal(first.key, "loop-a-r1");
  assert.equal(first.bot, "pi");
  assert.equal(first.messageId, "m1");
  assert.equal(first.output, "first");
  assert.equal(first.lateMs, 12);

  // The upgrade window: an old daemon appends after the first pass; the next open picks it up.
  writeFileSync(
    join(ledgerDir, "loop-a.jsonl"),
    `${[
      ...lines,
      JSON.stringify({
        runId: "loop-a-r3",
        at: "2026-11-06T01:00:00.000Z",
        loopId: "loop-a",
        round: 3,
        trigger: "tick",
        outcome: "noop",
      }),
    ].join("\n")}\n`,
  );
  importLegacyLedger(db, ledgerDir);
  assert.equal(db.query("SELECT count(*) c FROM round_history").get().c, 3);
  assert.ok(repo.findRound("loop-a-r3"));
});

test("TC-RH2 reads derive session and handle through the round's own rows", () => {
  const db = fresh();
  db.query(
    "INSERT INTO loops (id,cron,state,created_at) VALUES ('loop-a','*/30 * * * *','armed',?)",
  ).run(Date.now() - 7_200_000);
  db.query(
    "INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text,key,agent_session_id) VALUES ('loop','done',?,?,'d-x','t','r','loop-a-r1','ses-x')",
  ).run(Date.now() - 7_200_000, Date.now() - 7_200_000);
  const jobId = db.query("SELECT last_insert_rowid() AS id").get().id;
  db.query(
    "INSERT INTO loop_rounds (id,job_id,loop_id,round,started_at,harness_session_file) VALUES (41,?,'loop-a',1,?,'/tmp/x.jsonl')",
  ).run(jobId, Date.now() - 7_200_000);

  const repo = createRoundHistoryRepository(db);
  repo.appendRound("loop-a", {
    runId: "loop-a-r1",
    at: "2026-11-06T00:00:00.000Z",
    loopId: "loop-a",
    round: 1,
    roundId: 41,
    jobId: `job-${jobId}`,
    trigger: "tick",
    outcome: "ok",
    output: "first",
  });
  // Repeated attempts of the same run collapse to the latest — the unique key is the round's identity.
  repo.appendRound("loop-a", {
    runId: "loop-a-r1",
    at: "2026-11-06T00:05:00.000Z",
    loopId: "loop-a",
    round: 1,
    roundId: 41,
    jobId: `job-${jobId}`,
    trigger: "tick",
    outcome: "failed",
    error: "E3001",
    output: "second attempt",
  });
  assert.equal(db.query("SELECT count(*) c FROM round_history").get().c, 1);

  const round = repo.findRound("loop-a-r1");
  assert.ok(round);
  assert.equal(round.agentSessionId, "ses-x", "the session comes off the round's own job row");
  assert.equal(round.sessionFile, "/tmp/x.jsonl", "the handle comes off the stored round state");
  assert.equal(round.outcome, "failed");
  assert.equal(round.error, "E3001");

  repo.appendRound("loop-b", {
    runId: "loop-b-r1",
    at: "2026-11-06T02:00:00.000Z",
    loopId: "loop-b",
    round: 1,
    outcome: "ok",
  });
  assert.equal(repo.listRounds("loop-a").length, 1);
  assert.equal(repo.listRounds("loop-b").length, 1);
  repo.removeLoopHistory("loop-a");
  assert.equal(repo.findRound("loop-a-r1"), null, "the deleted root takes its history with it");
  assert.ok(repo.findRound("loop-b-r1"));
});

test("TC-RH3 migration 009 backfills the jobs side and retires the runtime copies", () => {
  const root = mkdtempSync(join(tmpdir(), "rh-slim-"));
  const upTo8 = join(root, "migrations");
  mkdirSync(upTo8);
  for (const name of readdirSync(MIGRATIONS_DIR)) {
    const number = migrationNumber(name);
    if (number !== null && number <= 8) copyFileSync(join(MIGRATIONS_DIR, name), join(upTo8, name));
  }
  const db = openStateDb(join(root, "relay-slack.db"), { migrationsDir: upTo8 });
  db.query(
    "INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text) VALUES ('conversation','done',?,?, 'd-gap','t','r')",
  ).run(Date.now() - 3_600_000, Date.now() - 3_600_000);
  const jobId = db.query("SELECT last_insert_rowid() AS id").get().id;
  db.query(
    "INSERT INTO job_runtime (job_id,instance_id,cutoff_at,cutoff_basis,last_activity_at,stall_silence_ms,stall_running_ms) VALUES (?, 'i-1', 111, 'turn-cap', 222, 5, 9)",
  ).run(jobId);

  assert.equal(applyMigrations(db), 9);
  const jobsSide = db
    .query("SELECT cutoff_at, cutoff_basis, last_activity_at FROM jobs WHERE id = ?")
    .get(jobId);
  assert.equal(jobsSide.cutoff_at, 111, "the runtime-only gap moved onto the jobs side");
  assert.equal(jobsSide.cutoff_basis, "turn-cap");
  assert.equal(jobsSide.last_activity_at, 222);
  const columns = db
    .query("PRAGMA table_info(job_runtime)")
    .all()
    .map((row) => row.name);
  for (const retired of [
    "cutoff_at",
    "cutoff_basis",
    "last_activity_at",
    "stall_silence_ms",
    "stall_running_ms",
  ]) {
    assert.ok(!columns.includes(retired), `${retired} is gone from job_runtime`);
  }
});
