import test from "node:test";
import assert from "node:assert/strict";
import { openStateDb } from "../src/state/db.mjs";
import { conversationFor } from "../src/state/queries.mjs";
import { ensureConversation, ensureThread, setAgentSession, touchThread } from "../src/state/write.mjs";

const now = Date.now();

function fresh() {
  return openStateDb(":memory:");
}

test("TC-DB16 ensureThread is idempotent and backfills what the first writer did not know", () => {
  const db = fresh();
  const first = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", rootText: "hi", at: now });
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

test("TC-DB17 ensureConversation keeps one row per (thread, bot) and carries the session handle", () => {
  const db = fresh();
  const tid = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", at: now });
  const pi = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const again = ensureConversation(db, { threadId: tid, botId: "pi", at: now + 1 });
  assert.equal(again, pi);
  const other = ensureConversation(db, { threadId: tid, botId: "opencode", at: now });
  assert.notEqual(other, pi);

  assert.equal(setAgentSession(db, pi, "ses-a"), true);
  assert.equal(conversationFor(db, "1796633842.660939", "pi").agent_session_id, "ses-a");
  assert.equal(conversationFor(db, "1796633842.660939", "opencode").agent_session_id, null, "另一个 bot 不受影响");
  assert.equal(setAgentSession(db, pi, null), true, "清空句柄也是允许的");
});

test("TC-DB18 touchThread only moves the clock forward", () => {
  const db = fresh();
  const tid = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", at: now });
  touchThread(db, tid, now + 5000);
  assert.equal(db.query("SELECT last_msg_at FROM threads WHERE id = ?").get(tid).last_msg_at, now + 5000);
  touchThread(db, tid, now);
  assert.equal(db.query("SELECT last_msg_at FROM threads WHERE id = ?").get(tid).last_msg_at, now + 5000, "an older stamp never rewinds the clock");
});
