import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";

const SCRIPT = fileURLToPath(new URL("../scripts/migrate-state-sqlite.mjs", import.meta.url));

function fixture(state) {
  const dir = mkdtempSync(join(tmpdir(), "relay-import-"));
  const statePath = join(dir, "relay-slack.json");
  writeFileSync(statePath, JSON.stringify(state));
  return { dir, statePath, dbPath: join(dir, "relay-slack.db") };
}

/** The three minimal shapes in an old document: a thread, a loop round, and a bound notice pointing to a thread. */
const STATE = {
  meta: { schemaVersion: 6 },
  convs: {
    "slack-1796633842660939-pi": { session: "slack-1796633842660939-pi", rootText: "hi", chatId: "C0", lastMsgTs: "2026-12-01T00:00:00.000Z", harnessSessionId: "ses-a" },
    "1795576326.932599": { session: "slack-1795576326932599", rootText: "old dotted", chatId: "C0", lastMsgTs: "2026-11-01T00:00:00.000Z" },
    "intake-slack-r7": { session: "slack-intake-slack-r7", rootText: "round 7", chatId: "C0", lastMsgTs: "2026-12-02T00:00:00.000Z", messageId: "1796633900000001" },
  },
  loops: { "intake-slack": { id: "intake-slack", cron: "0 9 * * *", state: "armed", createdAt: "2026-11-01T00:00:00.000Z" } },
  jobs: {
    "job-1": { id: "job-1", key: "slack-1796633842660939-pi", kind: "conversation", status: "done", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:10:00.000Z", inbound: { botId: "pi", text: "hi", rootText: "hi", dedupeId: "pi:1", channel: "C0", thread: "1796633842.660939" } },
    "job-2": { id: "job-2", key: "intake-slack-r7", kind: "loop", status: "done", createdAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T00:10:00.000Z", inbound: { botId: "pi", text: "round", rootText: "round", dedupeId: "intake-slack-r7", channel: "C0" } },
    "job-3": { id: "job-3", key: "intake-slack-r7", kind: "scheduled", status: "done", createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:10:00.000Z", inbound: { botId: "pi", text: "follow-up", rootText: "round", dedupeId: "follow-1", name: "follow-1", channel: "C0" } },
  },
  notices: {
    "ntc-1": { id: "ntc-1", messageId: "1796633950000001", sentAt: "2026-12-02T00:11:00.000Z", botId: "pi", text: "N9000:… broadcast\nno new candidates this round", reply: { mode: "conversation", key: "slack-1796633842660939-pi" } },
  },
  seen: { "follow-1": "job-3" },
};

test("TC-DB8 import lands every shape and keeps the indexes honest", () => {
  const { statePath, dbPath } = fixture(STATE);
  execFileSync(process.execPath, [SCRIPT, "--state", statePath, "--db", dbPath], { encoding: "utf8" });
  const db = new Database(dbPath, { readonly: true });
  assert.equal(db.query("SELECT count(*) c FROM threads").get().c, 3, "the thread, the old dotted one, and the loop result");
  const convs = db.query("SELECT bot_id, agent_session_id FROM conversations ORDER BY bot_id").all();
  assert.ok(convs.some((row) => row.agent_session_id === "ses-a"), "the thread keeps its harness handle");
  const rounds = db.query("SELECT loop_id, round, thread_id, job_id FROM loop_rounds").all();
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].loop_id, "intake-slack");
  assert.equal(rounds[0].job_id, 2, "the loop job owns the round");
  assert.ok(rounds[0].thread_id, "the round's posted message becomes a thread");
  const jobs = db.query("SELECT id, kind, conversation_id, target_loop_round_id FROM jobs ORDER BY id").all();
  assert.equal(jobs.length, 3);
  assert.equal(jobs[1].conversation_id, null, "a loop job has no conversation");
  assert.equal(jobs[2].target_loop_round_id, rounds[0].job_id === 2 ? db.query("SELECT id FROM loop_rounds").get().id : null, "the follow-up targets the round row");
  assert.equal(db.query("SELECT text FROM notices WHERE id = 1").get().text, "N9000:… broadcast\nno new candidates this round", "a notice keeps its body, whatever the old snapshot bound it to");
  assert.equal(db.query("SELECT count(*) c FROM pragma_table_info('notices') WHERE name = 'bound_conversation_id'").get().c, 0, "the binding column is gone");
  assert.equal(db.query("PRAGMA foreign_key_check").all().length, 0);
});

test("TC-DB9 dry run writes nothing", () => {
  const { statePath, dbPath } = fixture(STATE);
  const out = execFileSync(process.execPath, [SCRIPT, "--state", statePath, "--db", dbPath, "--dry-run"], { encoding: "utf8" });
  assert.match(out, /"dryRun": true/);
  assert.throws(() => new Database(dbPath, { readonly: true }).query("SELECT 1").get(), /(unable to open|no such table)/);
});
