import test from "node:test";
import assert from "node:assert/strict";
import { SCHEMA_VERSION, upgradeState } from "../src/state/schema.mjs";

test("TC-MB4 legacy thread keys and bare slack sessions upgrade to -pi", () => {
  const state = upgradeState({
    seen: {},
    convs: {
      "1792558469.808939": { session: "slack-1792558469808939", activeJob: null, messageId: null },
      "slack-111222": { session: "slack-111222", activeJob: "j1", messageId: "m1" },
    },
    alerts: {},
    jobs: {
      j1: {
        id: "j1",
        status: "done",
        inbound: { key: "1792558469.808939", session: "slack-1792558469808939", boundKey: null },
      },
    },
    inbox: [],
    notices: {
      n1: { reply: { mode: "conversation", key: "1792558469.808939" }, messageId: "m1", sentAt: "2026-01-01T00:00:00.000Z" },
    },
    loops: {},
    meta: { schemaVersion: 5, jobSeq: 1, noticeSeq: 1, loopRoundStamps: [] },
  });
  assert.equal(state.meta.schemaVersion, SCHEMA_VERSION);
  assert.ok(state.convs["slack-1792558469808939-pi"]);
  assert.equal(state.convs["slack-1792558469808939-pi"].session, "slack-1792558469808939-pi");
  assert.ok(state.convs["slack-111222-pi"]);
  assert.equal(state.jobs.j1.inbound.key, "slack-1792558469808939-pi");
  assert.equal(state.jobs.j1.inbound.session, "slack-1792558469808939-pi");
  assert.equal(state.notices.n1.reply.key, "slack-1792558469808939-pi");
});
