import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { loadState } from "../src/state/load.mjs";
import { ensureConversation, ensureThread, saveJob } from "../src/state/write.mjs";

const freshDb = () => openStateDb(":memory:");
import { openStateDb } from "../src/state/db.mjs";

const SCRIPT = new URL("../scripts/migrate-state-sqlite.mjs", import.meta.url).pathname;

const STATE = {
  meta: { schemaVersion: 6, jobSeq: 3 },
  convs: {
    "slack-1796633842660939-pi": { session: "slack-1796633842660939-pi", rootText: "hi", chatId: "C0", lastMsgTs: "2026-12-01T00:00:00.000Z", harnessSessionId: "ses-a" },
    "intake-slack-r7": { session: "slack-intake-slack-r7", rootText: "round 7", chatId: "C0", lastMsgTs: "2026-12-02T00:00:00.000Z", messageId: "1796633900000001" },
  },
  loops: { "intake-slack": { id: "intake-slack", cron: "0 9 * * *", state: "armed", createdAt: "2026-11-01T00:00:00.000Z" } },
  jobs: {
    "job-1": { id: "job-1", key: "slack-1796633842660939-pi", kind: "conversation", status: "done", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:10:00.000Z", inbound: { botId: "pi", text: "hi", rootText: "hi", dedupeId: "pi:1", channel: "C0", thread: "1796633842.660939", name: "first" } },
    "job-2": { id: "job-2", key: "intake-slack-r7", kind: "loop", status: "done", createdAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T00:10:00.000Z", inbound: { botId: "pi", text: "round", rootText: "round", dedupeId: "intake-slack-r7", channel: "C0" } },
  },
  notices: {},
  seen: {},
};

test("TC-DB33 the in-memory state can be rebuilt from the rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-load-"));
  const statePath = join(dir, "relay-slack.json");
  const dbPath = join(dir, "relay-slack.db");
  writeFileSync(statePath, JSON.stringify(STATE));
  execFileSync("bun", [SCRIPT, "--state", statePath, "--db", dbPath], { encoding: "utf8" });

  const db = new Database(dbPath, { readonly: true });
  const state = loadState(db);
  assert.deepEqual(Object.keys(state.convs).sort(), ["intake-slack-r7", "slack-1796633842660939-pi"]);
  assert.equal(state.convs["slack-1796633842660939-pi"].harnessSessionId, "ses-a");
  assert.equal(state.convs["slack-1796633842660939-pi"].rootText, "hi");
  assert.equal(state.convs["slack-1796633842660939-pi"].channel, "C0");
  assert.equal(state.convs["intake-slack-r7"].messageId, "1796633900000001");

  assert.equal(Object.keys(state.jobs).length, 2);
  assert.equal(state.jobs["job-1"].inbound.name, "first");
  assert.equal(state.jobs["job-1"].key, "slack-1796633842660939-pi");
  assert.equal(state.jobs["job-2"].key, "intake-slack-r7");
  assert.equal(state.loops["intake-slack"].cron, "0 9 * * *");
  assert.equal(state.loops["intake-slack"].state, "armed");
});

test("TC-DB34 a turn in retry still holds its conversation after a reload", () => {
  const db = freshDb();
  const tid = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", at: Date.now() });
  const cid = ensureConversation(db, { threadId: tid, botId: "pi", at: Date.now() });
  const job = { id: "job-41", kind: "conversation", status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), inbound: { text: "t", rootText: "t", dedupeId: "d41", channel: "C0" } };
  saveJob(db, job, { conversationId: cid });
  job.status = "retrying";
  job.deliveryRetryAt = new Date(Date.now() + 60_000).toISOString();
  job.waitFor = "settled";
  saveJob(db, job);
  const state = loadState(db);
  assert.equal(state.convs["slack-1796633842660939-pi"].activeJob, "job-41", "retrying 也占着会话");
  assert.equal(state.jobs["job-41"].deliveryRetryAt, job.deliveryRetryAt);
  assert.equal(state.jobs["job-41"].waitFor, "settled");
});
