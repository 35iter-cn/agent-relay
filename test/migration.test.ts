import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { applyMigrations, MIGRATIONS_DIR } from "../src/infra/sqlite/db.ts";

function legacyDb() {
  const dir = mkdtempSync(join(tmpdir(), "relay-mig-"));
  const oldDir = join(dir, "old");
  const allDir = join(dir, "all");
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const oldFiles = files.filter((name) => Number(name.slice(0, 3)) <= 10);
  cpSync(MIGRATIONS_DIR, allDir, { recursive: true });
  cpSync(MIGRATIONS_DIR, oldDir, { recursive: true });
  for (const name of files.filter((name) => Number(name.slice(0, 3)) > 10)) {
    // remove new migration from old dir
    rmSync(join(oldDir, name), { force: true });
  }
  const db = new Database(join(dir, "state.db"));
  db.exec("PRAGMA foreign_keys = OFF");
  applyMigrations(db, oldDir);
  expect(oldFiles.length).toBeGreaterThan(0);
  db.query(
    "INSERT INTO threads (thread_ts, channel, origin, root_text, last_msg_at, created_at) VALUES (?,?,?,?,?,?)",
  ).run("1700000000.000100", "C1", "user", "hello", 1000, 1000);
  db.query(
    "INSERT INTO conversations (thread_id, bot_id, created_at, reset_pending, soul_id) VALUES (1, 'pi', 1000, 0, NULL)",
  ).run();
  db.query(
    "INSERT INTO loops (id, title, cron, state, bot_id, prompt_file, prompt_inline, created_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run("daily-slack", "Daily", "0 9 * * *", "armed", "pi", "/tmp/p.md", 0, 1000);
  db.query(
    "INSERT INTO loop_rounds (loop_id, round, trigger, late_ms, last_line, started_at) VALUES (?,?,?,?,?,?)",
  ).run("daily-slack", 1, "tick", 0, "first", 1000);
  const job = db
    .query(
      `INSERT INTO jobs (conversation_id, kind, status, created_at, updated_at, channel, thread, reply_to, message_id,
      author_id, author_username, author_type, dedupe_id, bot_id, text, root_text, answer, attempts, chain, key)
     VALUES (1,'conversation','answered',1000,1000,'C1','1700000000.000100','1700000000.000100','1700000000.000101',
      'U1','hao','human','pi:1700000000.000101','pi','hello','hello','world',1,0,'slack-1700000000000100-pi')`,
    )
    .run();
  const jobId = Number(job.lastInsertRowid);
  db.query("INSERT INTO job_parts (job_id, seq, message_id, hash, sent_at) VALUES (?,?,?,?,?)").run(
    jobId,
    0,
    "m1",
    "hash",
    1000,
  );
  db.query(
    "INSERT INTO job_runtime (job_id, instance_id, pid, pool_id, pool_session_id, started_at) VALUES (?,?,?,?,?,?)",
  ).run(jobId, "i1", 123, null, null, 1000);
  db.query("INSERT INTO job_steers (job_id, seq, ts, text, consumed) VALUES (?,?,?,?,?)").run(
    jobId,
    1,
    "1",
    "steer",
    0,
  );
  db.query(
    `INSERT INTO jobs (kind, status, created_at, updated_at, due_at, message_id, dedupe_id, name, text, root_text, attempts, chain, key, conversation_id)
     VALUES ('scheduled','scheduled',1000,1000,2000,'m2','future-name','future-name','later body','later body',1,0,'slack-1700000000000100-pi',1)`,
  ).run();
  const loopJob = db
    .query(
      `INSERT INTO jobs (kind, status, created_at, updated_at, dedupe_id, text, root_text, attempts, chain, key, loop_output, noop)
     VALUES ('loop','answered',1000,1000,'daily-slack-r1','round title','round title',1,0,'daily-slack-r1','loop answer',0)`,
    )
    .run();
  db.query("UPDATE loop_rounds SET job_id = ? WHERE id = 1").run(Number(loopJob.lastInsertRowid));
  db.query(
    "INSERT INTO round_history (run_id, loop_id, round, at_ms, trigger, outcome) VALUES (?,?,?,?,?,?)",
  ).run("daily-slack-r5", "daily-slack", 5, 900, "tick", "noop");
  db.query(
    "INSERT INTO notices (message_id, sent_at, bot_id, code, text, prompt) VALUES ('n1', 1000, 'pi', 'N1001', 'Relay started', '')",
  ).run();
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db, allDir);
  return db;
}

describe("legacy schema hard-cutover migration", () => {
  test("moves conversations, turns, deliveries, schedules and rounds into the new schema and drops old tables", () => {
    const db = legacyDb();
    const tables = (
      db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    ).map((row) => row.name);
    for (const gone of [
      "jobs",
      "job_parts",
      "job_runtime",
      "job_steers",
      "job_attachments",
      "round_history",
      "legacy_jobs",
    ]) {
      expect(tables).not.toContain(gone);
    }
    for (const present of [
      "conversations",
      "turns",
      "deliveries",
      "delivery_parts",
      "schedules",
      "loop_rounds",
      "turn_steers",
    ]) {
      expect(tables).toContain(present);
    }
    const conversation = db.query("SELECT * FROM conversations WHERE id = 1").get() as Record<
      string,
      unknown
    >;
    expect(conversation.bot_id).toBe("pi");
    expect(conversation.active_turn_id).toBe("turn-1");
    const turns = db.query("SELECT * FROM turns ORDER BY id").all() as Array<
      Record<string, unknown>
    >;
    expect(turns.map((t) => t.id)).toEqual(["turn-1", "turn-3"]);
    expect(turns[0].origin).toBe("human");
    expect(turns[0].status).toBe("answered");
    expect(turns[0].result_text).toBe("world");
    expect(turns[0].lease_pid).toBe(123);
    const deliveries = db.query("SELECT * FROM deliveries").all() as Array<Record<string, unknown>>;
    expect(
      deliveries.some(
        (d) => d.turn_id === "turn-1" && d.content === "world" && d.state === "pending",
      ),
    ).toBe(true);
    const parts = db.query("SELECT * FROM delivery_parts").all() as Array<Record<string, unknown>>;
    expect(parts.some((p) => p.message_id === "m1")).toBe(true);
    const schedules = db.query("SELECT * FROM schedules").all() as Array<Record<string, unknown>>;
    expect(schedules).toHaveLength(1);
    expect(schedules[0].name).toBe("future-name");
    const rounds = db.query("SELECT * FROM loop_rounds").all() as Array<Record<string, unknown>>;
    expect(rounds.length).toBeGreaterThan(0);
    expect(rounds.some((r) => r.loop_id === "daily-slack" && r.status === "answered")).toBe(true);
    expect(rounds.some((r) => r.loop_id === "daily-slack" && r.round === 5)).toBe(true);
    const loop = db.query("SELECT last_round FROM loops WHERE id = 'daily-slack'").get() as Record<
      string,
      unknown
    >;
    expect(loop.last_round).toBe(5);
    const steers = db.query("SELECT * FROM turn_steers").all() as Array<Record<string, unknown>>;
    expect(steers.some((s) => s.turn_id === "turn-1" && s.text === "steer")).toBe(true);
    const notice = db.query("SELECT * FROM notices WHERE message_id = 'n1'").get() as Record<
      string,
      unknown
    >;
    expect(notice.code).toBe("N1001");
  });
});
