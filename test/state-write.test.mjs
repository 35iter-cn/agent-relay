import test from "node:test";
import assert from "node:assert/strict";
import { openStateDb } from "../src/state/db.mjs";
import { loadState } from "../src/state/load.mjs";
import { conversationFor } from "../src/state/queries.mjs";
import { ensureConversation, ensureLoop, ensureThread, rememberConversation, rememberRound, saveJob, setAgentSession, setRoundAgentSession, touchLoop, touchThread } from "../src/state/write.mjs";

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

test("TC-DB20 a notice reply records the thread origin as notice", () => {
  const db = fresh();
  const job = { key: "slack-1796285886281549-pi", createdAt: new Date(now).toISOString(), inbound: { channel: "C0", rootText: "通知正文" } };
  rememberConversation(db, job, { origin: "notice" });
  const row = db.query("SELECT origin, root_text FROM threads").get();
  assert.equal(row.origin, "notice");
  assert.equal(row.root_text, "通知正文");
  // 第二次以 user 身份命中同一 thread 也不改写来源
  rememberConversation(db, job, { origin: "user" });
  assert.equal(db.query("SELECT origin FROM threads").get().origin, "notice");
});

test("TC-DB21 saveJob writes the row and updates it in place", () => {
  const db = fresh();
  const tid = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", rootText: "hi", at: now });
  const cid = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const job = {
    id: "job-7",
    kind: "conversation",
    status: "queued",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    inbound: { text: "hi", rootText: "hi", dedupeId: "pi:1", channel: "C0", thread: "1796633842.660939", botId: "pi", mentioned: ["grok"] },
  };
  assert.equal(saveJob(db, job, { conversationId: cid }), 7);
  let row = db.query("SELECT * FROM jobs WHERE id = 7").get();
  assert.equal(row.conversation_id, cid);
  assert.equal(row.status, "queued");
  assert.equal(row.dedupe_id, "pi:1");
  assert.equal(row.mentioned, '["grok"]');

  job.status = "done";
  job.answer = "回答";
  job.updatedAt = new Date(now + 5000).toISOString();
  saveJob(db, job, { conversationId: cid });
  row = db.query("SELECT * FROM jobs WHERE id = 7").get();
  assert.equal(row.status, "done");
  assert.equal(row.answer, "回答");
  assert.equal(db.query("SELECT count(*) c FROM jobs").get().c, 1, "upsert, not a second row");
});

test("TC-DB23 saveJob keeps an existing conversation when the update omits it, and reads ntc-/key fields", () => {
  const db = fresh();
  const tid = ensureThread(db, { threadTs: "1796285886.281549", channel: "C0", rootText: "通知", at: now });
  const cid = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const job = {
    id: "job-9",
    key: "slack-1796285886281549-pi",
    kind: "conversation",
    status: "queued",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    noticeId: "ntc-12",
    inbound: { text: "回通知", rootText: "通知", dedupeId: "d9", channel: "C0" },
  };
  saveJob(db, job, { conversationId: cid });
  let row = db.query("SELECT * FROM jobs WHERE id = 9").get();
  assert.equal(row.conversation_id, cid);
  assert.equal(row.notice_id, 12, "ntc-12 落成整数 12");
  assert.equal(row.bot_id, "pi", "bot 从 key 后缀补上");

  // 终态写入不带 conversationId：外键必须留原值，否则 CHECK 会炸
  job.status = "done";
  job.answer = "ok";
  saveJob(db, job);
  row = db.query("SELECT * FROM jobs WHERE id = 9").get();
  assert.equal(row.conversation_id, cid);
  assert.equal(row.status, "done");
});

test("TC-DB25 the in-flight statuses are rows too", () => {
  const db = fresh();
  const tid = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", at: now });
  const cid = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const job = {
    id: "job-11",
    kind: "conversation",
    status: "running",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    inbound: { text: "t", rootText: "t", dedupeId: "d11", channel: "C0" },
  };
  saveJob(db, job, { conversationId: cid });
  for (const status of ["retrying", "answered"]) {
    job.status = status;
    saveJob(db, job);
    assert.equal(db.query("SELECT status FROM jobs WHERE id = 11").get().status, status, `${status} 是内核真实状态，也要落库`);
  }
  job.status = "failed";
  saveJob(db, job);
  assert.equal(db.query("SELECT status FROM jobs WHERE id = 11").get().status, "failed");
});

test("TC-DB26 a round row is keyed by (loop, round) and points back at its job once", () => {
  const db = fresh();
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run("intake-slack", "0 9 * * *", "armed", now);
  const loopJob = (id) => saveJob(db, { id, kind: "loop", status: "running", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), inbound: { text: "r", rootText: "r", dedupeId: id } });
  loopJob("job-21");
  loopJob("job-22");
  const first = rememberRound(db, { loopId: "intake-slack", round: 5, jobId: "job-21", startedAt: now });
  const again = rememberRound(db, { loopId: "intake-slack", round: 5, jobId: "job-21", startedAt: now + 1000 });
  assert.equal(again, first, "same round, same row");
  assert.equal(db.query("SELECT job_id FROM loop_rounds WHERE id = ?").get(first).job_id, 21);
  const other = rememberRound(db, { loopId: "intake-slack", round: 6, jobId: "job-22", startedAt: now });
  assert.notEqual(other, first);
  assert.equal(db.query("SELECT count(*) c FROM loop_rounds").get().c, 2);
});

test("TC-DB34 setRoundAgentSession updates only that round's harness handle", () => {
  const db = fresh();
  ensureLoop(db, { id: "intake-slack", cron: "0 9 * * *", state: "armed" }, now);
  const a = rememberRound(db, { loopId: "intake-slack", round: 1, startedAt: now });
  const b = rememberRound(db, { loopId: "intake-slack", round: 2, startedAt: now });
  assert.equal(setRoundAgentSession(db, a, "ses-round-1"), true);
  assert.equal(db.query("SELECT agent_session_id FROM loop_rounds WHERE id = ?").get(a).agent_session_id, "ses-round-1");
  assert.equal(db.query("SELECT agent_session_id FROM loop_rounds WHERE id = ?").get(b).agent_session_id, null, "另一轮不受影响");
  assert.equal(setRoundAgentSession(db, a, null), true, "清空句柄也是允许的");
});

test("TC-DB27 ensureLoop provides the parent row a round needs, without overwriting", () => {
  const db = fresh();
  const loop = { id: "intake-slack", cron: "0 9 * * *", state: "armed", title: "intake" };
  assert.equal(ensureLoop(db, loop, now), "intake-slack");
  assert.equal(db.query("SELECT title FROM loops WHERE id = 'intake-slack'").get().title, "intake");
  assert.equal(ensureLoop(db, { ...loop, title: "changed" }, now), "intake-slack");
  assert.equal(db.query("SELECT title FROM loops WHERE id = 'intake-slack'").get().title, "intake", "已有的行不覆盖");
  const round = rememberRound(db, { loopId: "intake-slack", round: 1, jobId: null, startedAt: now });
  assert.ok(round, "父行补上之后 round 才插得进去");
});

test("TC-DB28 a follow-up without a conversation lands on its target round, and the loop counter advances", () => {
  const db = fresh();
  ensureLoop(db, { id: "intake-slack", cron: "0 9 * * *", state: "armed" }, now);
  const loopJob = { id: "job-31", kind: "loop", status: "running", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), inbound: { text: "r", rootText: "r", dedupeId: "r1" } };
  saveJob(db, loopJob);
  const round = rememberRound(db, { loopId: "intake-slack", round: 2, jobId: "job-31", startedAt: now });
  const followUp = { id: "job-32", kind: "scheduled", status: "queued", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), inbound: { text: "后续", rootText: "r", dedupeId: "f1", name: "follow-1" } };
  saveJob(db, followUp, { targetRoundId: round });
  const row = db.query("SELECT conversation_id, target_loop_round_id FROM jobs WHERE id = 32").get();
  assert.equal(row.conversation_id, null);
  assert.equal(row.target_loop_round_id, round);

  touchLoop(db, { loopId: "intake-slack", round: 2, runId: "intake-slack-r2", at: now });
  const loopRow = db.query("SELECT last_round, last_run_id FROM loops WHERE id = 'intake-slack'").get();
  assert.equal(loopRow.last_round, 2, "ensureLoop 之后每轮都要推进计数");
  assert.equal(loopRow.last_run_id, "intake-slack-r2");
});

test("TC-DB37 saveJob persists inbound attachments and load reads them back", () => {
  const db = fresh();
  const tid = ensureThread(db, { threadTs: "1796633842.660939", channel: "C0", rootText: "看图", at: now });
  const cid = ensureConversation(db, { threadId: tid, botId: "pi", at: now });
  const job = {
    id: "job-37",
    kind: "conversation",
    status: "queued",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    inbound: {
      text: "看图", rootText: "看图", dedupeId: "pi:37", channel: "C0", thread: "1796633842.660939", botId: "pi",
      attachments: [
        { kind: "image", path: "/tmp/uploads/a.png", name: "a.png", mime: "image/png" },
        { kind: "file", path: "/tmp/uploads/b.pdf", name: "b.pdf", mime: "application/pdf" },
      ],
    },
  };
  assert.equal(saveJob(db, job, { conversationId: cid }), 37);
  const rows = db.query("SELECT seq, kind, path, name FROM job_attachments WHERE job_id = 37 ORDER BY seq").all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, "image");
  assert.equal(rows[0].path, "/tmp/uploads/a.png");
  assert.equal(rows[0].name, "a.png");
  assert.equal(rows[1].kind, "file");
  assert.equal(rows[1].name, "b.pdf");

  // 读回：重启重建 job，附件还在。mime 不落库，kind 与路径足够重建。
  const state = loadState(db);
  const restored = state.jobs["job-37"];
  assert.deepEqual(restored.inbound.attachments.map((a) => ({ kind: a.kind, path: a.path, name: a.name })), [
    { kind: "image", path: "/tmp/uploads/a.png", name: "a.png" },
    { kind: "file", path: "/tmp/uploads/b.pdf", name: "b.pdf" },
  ]);

  // 再存一次不会多出重复行。
  saveJob(db, job, { conversationId: cid });
  assert.equal(db.query("SELECT count(*) c FROM job_attachments WHERE job_id = 37").get().c, 2);
});
