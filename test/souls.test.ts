import test from "node:test";
import assert from "node:assert/strict";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import {
  SOUL_MAX_BYTES,
  validateSoulContent,
  validateSoulName,
} from "../src/domain/souls/model.ts";
import {
  clearResetPending,
  conversationNeedsReset,
  conversationSoulId,
  conversationsUsingSoul,
  deleteSoul,
  listSouls,
  markSoulChanged,
  setConversationSoul,
  soulByName,
  soulForConversation,
  upsertSoul,
} from "../src/adapters/persistence/souls.ts";

function seeds(db) {
  db.query(
    "INSERT INTO threads (thread_ts,channel,origin,root_text,last_msg_at,created_at) VALUES (?,?,?,?,?,?)",
  ).run("1796633842.660939", "C0", "user", "hi", Date.now(), Date.now());
  const threadId = db
    .query("SELECT id FROM threads WHERE thread_ts = ?")
    .get("1796633842.660939").id;
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(
    threadId,
    "pi",
    Date.now(),
  );
  const conversationId = db
    .query("SELECT id FROM conversations WHERE thread_id = ? AND bot_id = ?")
    .get(threadId, "pi").id;
  return { threadId, conversationId };
}

test("TC-SL1 a soul is stored once per name; the second write updates the first", () => {
  const db = openStateDb(":memory:");
  const first = upsertSoul(db, { name: "reviewer", content: "strict", createdBy: "U1", at: 1000 });
  assert.equal(first.created, true);
  const second = upsertSoul(db, {
    name: "reviewer",
    content: "more strict",
    createdBy: "U2",
    at: 2000,
  });
  assert.equal(second.created, false);
  assert.equal(second.id, first.id, "same name keeps its row");
  const row = soulByName(db, "reviewer");
  assert.equal(row.content, "more strict");
  assert.equal(row.created_by, "U1", "the first author stays the author");
  assert.equal(row.updated_at, 2000);
  assert.equal(listSouls(db).length, 1);

  const same = upsertSoul(db, { name: "reviewer", content: "more strict", at: 3000 });
  assert.equal(same.changed, false, "the same body is not an edit");
  assert.equal(soulByName(db, "reviewer").updated_at, 2000);
});

test("TC-SL2 the name and the body have one shape, checked on write", () => {
  assert.equal(validateSoulName("reviewer"), null);
  assert.equal(validateSoulName("a.b_c-1"), null);
  assert.equal(validateSoulName(""), "name-required");
  assert.equal(validateSoulName("Reviewer"), "bad-name");
  assert.equal(validateSoulName("a b"), "bad-name");
  assert.equal(validateSoulName(`a${"b".repeat(64)}`), "bad-name");

  assert.equal(validateSoulContent("You are a reviewer."), null);
  assert.equal(validateSoulContent("   "), "content-required");
  assert.equal(validateSoulContent("x".repeat(SOUL_MAX_BYTES + 1)), "content-too-long");
  assert.equal(validateSoulContent("x".repeat(SOUL_MAX_BYTES)), null);
  assert.equal(validateSoulContent("before </soul> after"), "bad-content");
  assert.equal(validateSoulContent('<SOUL name="x">'), "bad-content");
});

test("TC-SL3 binding a soul is per conversation and marks the next turn for a fresh session", () => {
  const db = openStateDb(":memory:");
  const { conversationId } = seeds(db);
  const soul = upsertSoul(db, { name: "reviewer", content: "strict", at: 1 });
  assert.equal(soulForConversation(db, conversationId), null);
  assert.equal(conversationNeedsReset(db, conversationId), false);

  setConversationSoul(db, conversationId, soul.id);
  assert.equal(conversationSoulId(db, conversationId), soul.id);
  assert.equal(conversationNeedsReset(db, conversationId), true);
  assert.equal(soulForConversation(db, conversationId).content, "strict");

  clearResetPending(db, conversationId);
  assert.equal(
    conversationNeedsReset(db, conversationId),
    false,
    "the reset is spent once the turn starts",
  );

  setConversationSoul(db, conversationId, null);
  assert.equal(conversationSoulId(db, conversationId), null);
  assert.equal(soulForConversation(db, conversationId), null);
});

test("TC-SL4 editing a soul marks every conversation using it, and only those", () => {
  const db = openStateDb(":memory:");
  const { threadId, conversationId } = seeds(db);
  db.query("INSERT INTO conversations (thread_id,bot_id,created_at) VALUES (?,?,?)").run(
    threadId,
    "grok",
    Date.now(),
  );
  const other = db
    .query("SELECT id FROM conversations WHERE thread_id = ? AND bot_id = ?")
    .get(threadId, "grok").id;
  const solo = upsertSoul(db, { name: "reviewer", content: "strict", at: 1 });
  const unused = upsertSoul(db, { name: "unused", content: "nobody uses it", at: 1 });
  setConversationSoul(db, conversationId, solo.id);
  clearResetPending(db, conversationId);
  clearResetPending(db, other);

  assert.deepEqual(markSoulChanged(db, solo.id), [conversationId]);
  assert.equal(conversationNeedsReset(db, conversationId), true);
  assert.equal(
    conversationNeedsReset(db, other),
    false,
    "another bot's conversation is not touched",
  );
  assert.deepEqual(markSoulChanged(db, unused.id), []);
});

test("TC-SL5 a soul in use cannot be deleted; the conversation rows answer that question", () => {
  const db = openStateDb(":memory:");
  const { conversationId } = seeds(db);
  const soul = upsertSoul(db, { name: "reviewer", content: "strict", at: 1 });
  setConversationSoul(db, conversationId, soul.id);
  assert.deepEqual(
    conversationsUsingSoul(db, soul.id).map((row) => row.id),
    [conversationId],
  );

  setConversationSoul(db, conversationId, null);
  assert.deepEqual(conversationsUsingSoul(db, soul.id), []);
  deleteSoul(db, soul.id);
  assert.equal(soulByName(db, "reviewer"), null);
});

test("TC-SL6 the soul outlives the conversation; pruning a thread leaves the library alone", () => {
  const db = openStateDb(":memory:");
  const { threadId } = seeds(db);
  const soul = upsertSoul(db, { name: "reviewer", content: "strict", at: 1 });
  db.query("DELETE FROM threads WHERE id = ?").run(threadId);
  assert.equal(db.query("SELECT count(*) c FROM conversations").get().c, 0);
  assert.equal(soulByName(db, "reviewer").id, soul.id);
});
