import test from "node:test";
import assert from "node:assert/strict";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { createRepositories } from "../src/adapters/persistence/repositories.ts";

test("TC-REPO1 reads return independent records and saving one does not mutate another snapshot", () => {
  const db = openStateDb(":memory:");
  const repos = createRepositories(db);
  const key = "slack-1796633842660939-pi";
  const created = repos.jobs.add(
    repos.jobs.build(
      {
        key,
        session: key,
        dedupeId: "m1",
        text: "hello",
        rootText: "hello",
        channel: "C0",
        messageId: "1796633842.660939",
        attachments: [],
      },
      () => new Date(1000).toISOString(),
      { status: "queued" },
    ),
  );
  const first = repos.jobs.get(String(created.id));
  const second = repos.jobs.get(String(created.id));
  assert.ok(first && second);
  assert.notEqual(first, second, "each read returns a fresh record");
  first.answer = "unsaved";
  assert.equal(second.answer, undefined, "mutating one record leaves another untouched");
  assert.equal(repos.jobs.get(String(created.id))?.answer, undefined, "unsaved changes stay local");

  second.status = "answered";
  second.answer = "saved";
  repos.jobs.save(second);
  assert.equal(first.status, "queued", "saving one snapshot does not touch the old one");
  assert.equal(first.answer, "unsaved", "saving one snapshot leaves the other object alone");
  const reread = repos.jobs.get(String(created.id));
  assert.equal(reread?.status, "answered");
  assert.equal(reread?.answer, "saved");
});

test("TC-REPO2 conversations and loops also return independent records", () => {
  const db = openStateDb(":memory:");
  const repos = createRepositories(db);
  const entry = repos.convs.ensure("slack-1796633842660939-pi", { session: "s" });
  assert.ok(entry);
  entry.rootText = "one";
  repos.convs.save(entry);
  const a = repos.convs.get("slack-1796633842660939-pi");
  const b = repos.convs.get("slack-1796633842660939-pi");
  assert.ok(a && b);
  assert.notEqual(a, b);
  a.harnessSessionId = "unsaved";
  assert.equal(b.harnessSessionId, null);
  assert.equal(repos.convs.get("slack-1796633842660939-pi")?.harnessSessionId, null);

  repos.loops.add({
    id: "loop-1",
    title: "t",
    cron: "0 9 * * *",
    state: "armed",
    createdAt: new Date(1000).toISOString(),
    failStreak: 0,
    lastRound: 0,
  });
  const la = repos.loops.get("loop-1");
  const lb = repos.loops.get("loop-1");
  assert.ok(la && lb);
  assert.notEqual(la, lb);
  la.title = "unsaved";
  assert.equal(lb.title, "t");
});

test("TC-REPO3 repositories expose capabilities, not the database or a raw identity pass-through", () => {
  const repos = createRepositories(openStateDb(":memory:"));
  for (const name of [
    "jobs",
    "convs",
    "loops",
    "notices",
    "seen",
    "meta",
    "restart",
    "workerSessions",
    "addresses",
    "conversations",
    "souls",
    "steers",
    "prompts",
    "history",
  ])
    assert.ok(name in repos, `missing capability ${name}`);
  assert.equal("db" in repos, false);
  assert.equal("raw" in repos, false);
});
