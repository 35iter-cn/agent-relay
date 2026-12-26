import test from "node:test";
import assert from "node:assert/strict";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { JOB_RETENTION_MS, MAX_JOBS, pruneStateDb } from "../src/infra/sqlite/prune.ts";
import { createRepositories } from "../src/adapters/persistence/repositories.ts";
import type { SqliteDb } from "../src/application/contracts/storage.ts";

const now = Date.parse("2026-10-26T12:00:00Z");
const ago = (ms) => now - ms;

function insertJob(
  db: SqliteDb,
  {
    key,
    status,
    updatedAt,
    name = null,
    dedupe = null,
  }: {
    key: string;
    status: string;
    updatedAt: number;
    name?: string | null;
    dedupe?: string | null;
  },
) {
  const row = db
    .query(
      "INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,name,text,root_text,key) VALUES ('conversation',?,?,?,?,?,'hi','hi',?)",
    )
    .run(status, updatedAt, updatedAt, dedupe ?? `d-${key}-${status}`, name, key);
  return Number(row.lastInsertRowid);
}

function base() {
  const db = openStateDb(":memory:");
  const done = insertJob(db, {
    key: "th-old",
    status: "done",
    updatedAt: ago(JOB_RETENTION_MS + 86_400_000),
    name: "old-name",
    dedupe: "d-th-old",
  });
  const fresh = insertJob(db, { key: "th-new", status: "done", updatedAt: ago(60_000) });
  const running = insertJob(db, {
    key: "th-run",
    status: "running",
    updatedAt: ago(JOB_RETENTION_MS * 2),
  });
  const queued = insertJob(db, {
    key: "th-queue",
    status: "queued",
    updatedAt: ago(JOB_RETENTION_MS * 2),
  });
  const answered = insertJob(db, {
    key: "th-answer",
    status: "answered",
    updatedAt: ago(JOB_RETENTION_MS * 2),
  });
  return { db, done, fresh, running, queued, answered };
}

test("pruneStateDb drops finished jobs past the retention window, keeps answered and the rest", () => {
  const { db, done, fresh, running, queued, answered } = base();
  const dropped = pruneStateDb(db, now);
  assert.equal(dropped, 1);
  const ids = db
    .query("SELECT id FROM jobs ORDER BY id")
    .all()
    .map((row) => row.id);
  assert.equal(ids.includes(done), false);
  assert.ok(ids.includes(answered), "answered is still in the delivery flow, never pruned");
  assert.ok(ids.includes(fresh));
  assert.ok(ids.includes(running));
  assert.ok(ids.includes(queued));
});

test("pruneStateDb keeps unfinished jobs and anything still queued or active", () => {
  const { db, running, queued, answered, fresh } = base();
  pruneStateDb(db, now);
  assert.equal(db.query("SELECT count(*) c FROM jobs").get().c, 4);
  assert.equal(db.query("SELECT status FROM jobs WHERE id = ?").get(running).status, "running");
  assert.equal(db.query("SELECT status FROM jobs WHERE id = ?").get(queued).status, "queued");
  assert.equal(db.query("SELECT status FROM jobs WHERE id = ?").get(answered).status, "answered");
  assert.equal(db.query("SELECT status FROM jobs WHERE id = ?").get(fresh).status, "done");
});

test("pruneStateDb releases the pruned job's dedupe and name", () => {
  const { db, done } = base();
  pruneStateDb(db, now);
  const repos = createRepositories(db);
  assert.equal(repos.jobs.get(done), null);
  assert.equal(repos.seen.get("d-th-old"), null);
  assert.equal(repos.seen.get("old-name"), null);
});

test("pruneStateDb caps the table at maxJobs, oldest finished first", () => {
  const db = openStateDb(":memory:");
  for (let i = 0; i < 8; i += 1)
    insertJob(db, { key: `th-${i}`, status: "done", updatedAt: ago((10 - i) * 60_000) });
  const dropped = pruneStateDb(db, now, { jobRetentionMs: JOB_RETENTION_MS, maxJobs: 5 });
  assert.equal(dropped, 3);
  assert.equal(db.query("SELECT count(*) c FROM jobs").get().c, 5);
  const keys = db
    .query("SELECT key FROM jobs ORDER BY key")
    .all()
    .map((row) => row.key);
  assert.equal(keys.includes("th-0"), false);
  assert.equal(keys.includes("th-7"), true);
});

test("pruneStateDb never drops the table below maxJobs when unfinished jobs dominate", () => {
  const db = openStateDb(":memory:");
  for (let i = 0; i < 4; i += 1)
    insertJob(db, { key: `th-run-${i}`, status: "running", updatedAt: ago(i * 1000) });
  assert.equal(pruneStateDb(db, now, { maxJobs: 1 }), 0);
  assert.equal(db.query("SELECT count(*) c FROM jobs").get().c, 4);
  assert.equal(MAX_JOBS, 2000);
});
