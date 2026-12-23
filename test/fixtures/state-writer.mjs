#!/usr/bin/env bun
/**
 * A real writer for the crash-safety test: it keeps flushing a multi-megabyte state
 * document until it is killed. The parent reads the file while this runs and then
 * SIGKILLs it, so a torn write, a half-renamed file or a stale temp file left in the
 * way of the next snapshot would show up as an unparseable document.
 *
 * argv: <dir> <bytes-per-job> <jobs>
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createStateStore } from "../../src/infra/state/store.mjs";

const dir = process.argv[2];
const width = Number(process.argv[3] ?? 2_000);
const jobs = Number(process.argv[4] ?? 1_200);
mkdirSync(dir, { recursive: true });

const file = join(dir, "relay-fake.json");
const body = "x".repeat(width);

const store = createStateStore({ file, flushMs: 1_000 });
for (let i = 0; i < jobs; i += 1) {
  store.state.jobs[`job-${i}`] = { id: `job-${i}`, key: `k-${i}`, status: "done", updatedAt: new Date().toISOString(), inbound: { text: body } };
}
store.state.meta.jobSeq = 0;
store.save();
store.flush();

let seq = 0;
process.stdout.write(`ready ${file}\n`);
const timer = setInterval(() => {
  seq += 1;
  store.state.meta.jobSeq = seq;
  store.state.jobs["job-0"].updatedAt = new Date().toISOString();
  store.save();
  store.flush();
}, 2);
