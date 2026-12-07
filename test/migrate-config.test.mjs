import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { emptyState } from "../src/state/schema.mjs";
import { createJob } from "../src/jobs/model.mjs";
import { dropInflight, migrateRelayConfig, stripRetiredRelayKeys } from "../scripts/migrate-config.mjs";

function stateWith() {
  const state = emptyState();
  const add = (key, status) => {
    const job = createJob(state, { key, session: `fs-${key}`, dedupeId: `d-${key}`, text: "x" });
    job.status = status;
    state.jobs[job.id] = job;
    state.seen[job.inbound.dedupeId] = job.id;
    return job;
  };
  const running = add("th-1", "running");
  const queued = add("th-2", "queued");
  const answered = add("th-3", "answered");
  const done = add("th-4", "done");
  add("th-5", "interrupted");
  state.inbox.push(queued.id);
  state.convs["th-1"] = { session: "fs-th-1", activeJob: running.id };
  return { state, running, queued, answered, done };
}

test("dropInflight removes running, queued and answered jobs and cleans pointers", () => {
  const { state, running, queued, answered, done } = stateWith();
  assert.equal(dropInflight(state), 3);
  assert.equal(state.jobs[running.id], undefined);
  assert.equal(state.jobs[queued.id], undefined);
  assert.equal(state.jobs[answered.id], undefined);
  assert.ok(state.jobs[done.id]);
  assert.equal(state.inbox.length, 0);
  assert.equal(state.seen["d-th-1"], "legacy");
  assert.equal(state.convs["th-1"].activeJob, null);
});

test("dropInflight keeps terminal statuses untouched", () => {
  const { state } = stateWith();
  dropInflight(state);
  const statuses = Object.values(state.jobs).map((job) => job.status).sort();
  assert.deepEqual(statuses, ["done", "interrupted"]);
});

test("TC-MC5 retired relay keys are stripped and the surviving identity stays", () => {
  const config = {
    slack: { allowedUser: "U-1" },
    relay: {
      timeZone: "Asia/Shanghai",
      pool: { enabled: true, maxSessions: 3 },
      restart: { waitMs: 0, unit: "relay@%p" },
    },
  };
  const removed = stripRetiredRelayKeys(config);
  assert.deepEqual(removed.sort(), ["relay.pool.enabled", "relay.pool.maxSessions", "relay.restart.waitMs"]);
  assert.deepEqual(config.relay, { timeZone: "Asia/Shanghai", restart: { unit: "relay@%p" } }, "timeZone and restart.unit survive");
});

test("TC-MC6 migrateRelayConfig writes once and a dry run changes nothing", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "relay-migrate-")), "agent-relay");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ relay: { pool: { enabled: true }, restart: { waitMs: 0 } } }), { mode: 0o600 });

  const dry = migrateRelayConfig(file, { dryRun: true });
  assert.deepEqual(dry.removed.sort(), ["relay.pool.enabled", "relay.restart.waitMs"]);
  assert.equal(dry.write, true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).relay.pool, { enabled: true }, "a dry run writes nothing");

  const real = migrateRelayConfig(file);
  assert.deepEqual(real.removed.sort(), ["relay.pool.enabled", "relay.restart.waitMs"]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).relay, {}, "the retired keys are gone");
  assert.equal(migrateRelayConfig(file).write, false, "a second run changes nothing");
});
