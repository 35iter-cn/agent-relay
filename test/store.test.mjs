import test from "node:test";
import assert from "node:assert/strict";
import { adapterSurface } from "./fixtures/adapter-surface.mjs";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createCore } from "../src/runtime/core.mjs";
import { createStateStore } from "../src/state/store.mjs";
import { emptyState } from "../src/state/schema.mjs";
import { readJson } from "../src/shared/json.mjs";
import { workerFromChild } from "./fixtures/rpc-stub.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WRITER = join(ROOT, "test/fixtures/state-writer.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const STATE_KEYS = ["cursor", "seen", "convs", "threadSpeak", "alerts", "jobs", "inbox", "notices", "loops", "meta"];

function tempStore({ flushMs = 60 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-store-"));
  const file = join(dir, "relay-fake.json");
  writeFileSync(file, JSON.stringify(emptyState()));
  const events = [];
  const store = createStateStore({ file, flushMs, onWrite: (event) => events.push(event) });
  return { dir, file, events, store, flushes: () => events.filter((event) => event.kind === "flush") };
}

test("TC-CO1 a burst of saves inside one window reaches the disk as one snapshot", async () => {
  const { file, events, store, flushes } = tempStore();
  for (let i = 0; i < 9; i += 1) {
    store.state.meta.jobSeq = i;
    store.save();
  }
  assert.equal(flushes().length, 0, "nothing is written while the window is open");
  await sleep(150);
  assert.equal(flushes().length, 1, "nine saves, one write");
  assert.equal(store.stats.saves, 9, "every save is still counted");
  assert.equal(readJson(file, {}).meta.jobSeq, 8, "the snapshot holds the last state, not the first");
  assert.equal(events[events.length - 1].kind, "flush");
});

test("TC-CO2 flush writes at once (no waiting for the window) and is a no-op when clean", () => {
  const { file, flushes, store } = tempStore({ flushMs: 60_000 });
  store.state.meta.jobSeq = 41;
  store.save();
  assert.equal(flushes().length, 0);
  const started = Date.now();
  store.flush();
  assert.ok(Date.now() - started < 1_000, "a flush does not wait for the window");
  assert.equal(readJson(file, {}).meta.jobSeq, 41);
  assert.equal(flushes().length, 1);
  store.flush();
  store.flush();
  assert.equal(flushes().length, 1, "a clean state is never written twice");
  assert.equal(store.isDirty(), false);
});

test("TC-CO6 a failed flush arms a retry, so the state is not stranded in memory", { skip: process.platform === "win32" }, async () => {
  const { dir, file, store, flushes } = tempStore();
  chmodSync(dir, 0o500);
  try {
    store.state.meta.jobSeq = 7;
    store.save();
    await sleep(150);
    assert.equal(flushes().length, 0, "the write failed, so nothing reached the disk");
    assert.equal(store.isDirty(), true, "the state is still pending");
    assert.equal(readJson(file, {}).meta.jobSeq === 7, false, "the disk still holds the previous snapshot");
  } finally {
    chmodSync(dir, 0o700);
  }
  await sleep(300);
  assert.equal(store.isDirty(), false, "the retry wrote it without another save");
  assert.equal(readJson(file, {}).meta.jobSeq, 7, "the retry carries the state, not a stale copy");
  assert.equal(flushes().length >= 1, true);
});

function fakeChild({ stdout = "ok", code = 0 } = {}) {
  const child = new EventEmitter();
  child.pid = 999999;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.emit("data", stdout);
    child.emit("close", code);
  });
  return child;
}

function coreHarness() {
  const dir = mkdtempSync(join(tmpdir(), "relay-store-core-"));
  const configDir = join(dir, ".config/agent-relay");
  const sessionsDir = join(dir, "sessions");
  for (const path of [configDir, sessionsDir, join(dir, "logs")]) mkdirSync(path, { recursive: true });
  const config = {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    promptsDir: join(ROOT, "src/prompts"),
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    loopHistoryDir: join(configDir, "loops"),
    cli: "agent-relay",
    readEnv: () => ({}),
    envFile: (name) => join(configDir, name),
    stateFile: () => join(configDir, "relay-fake.json"),
    commandDir: () => join(configDir, "relay-fake.cmd"),
  };
  const file = config.stateFile();
  writeFileSync(file, JSON.stringify(emptyState()));
  const events = [];
  const replies = [];
  const adapter = {
    ...adapterSurface(),
    name: "fake",
    allowedUser: "u-ok",
    chunkLimit: 4000,
    timeoutMs: 1_000,
    maxWorkers: 1,
    queueDepth: 1,
    worker: "stub",
    piBin: "/bin/true",
    sessionFor: (key) => `fs-${key}`,
    reply: async (inbound, text) => (replies.push(text), { messageId: `m-${replies.length}` }),
    postNotice: async (text) => (replies.push(text), { messageId: `n-${replies.length}` }),
  };
  const core = createCore({
    adapter,
    config,
    deps: {
      onStateWrite: (event) => events.push(event),
      workerFactory: (options = {}) => workerFromChild(fakeChild(), options),
      log: () => {},
    },
  });
  return { core, file, events, replies, flushes: () => events.filter((event) => event.kind === "flush"), saves: () => events.filter((event) => event.kind === "save") };
}

test("TC-CO3 one turn coalesces its saves into two writes, and the outcome is on disk", async () => {
  const { core, file, flushes, saves } = coreHarness();
  await core.handle({ key: "th-co", session: "fs-th-co", dedupeId: "m1", authorId: "u-ok", text: "hello", channel: "c1" });
  await sleep(30);
  const job = Object.values(core.state.jobs)[0];
  assert.equal(job.status, "done");
  assert.ok(saves().length >= 5, `a turn still marks the state ${saves().length} times`);
  assert.equal(flushes().length, 2, "one flush before the answer is delivered, one when the turn ends");
  const onDisk = readJson(file, {});
  assert.equal(onDisk.jobs[job.id].status, "done", "a CLI reading the file after the turn sees the outcome");
});

function startWriter(dir) {
  const child = spawn(process.execPath, [WRITER, dir, "2000", "1200"], { stdio: ["ignore", "pipe", "pipe"] });
  const errors = [];
  child.stderr.on("data", (chunk) => errors.push(String(chunk)));
  return { child, errors };
}

async function waitReady({ child, errors }) {
  await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`state writer never became ready: ${errors.join("")}`)), 20_000);
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      if (out.includes("ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("error", reject);
  });
}

function assertComplete(state, where) {
  assert.deepEqual(Object.keys(state).sort(), [...STATE_KEYS].sort(), `${where}: every top-level key is present`);
  assert.ok(Number.isInteger(state.meta.schemaVersion), `${where}: meta is complete`);
  assert.ok(Number.isInteger(state.meta.jobSeq), `${where}: meta.jobSeq is complete`);
  assert.equal(Object.keys(state.jobs).length, 1200, `${where}: the jobs table is whole`);
  assert.ok(state.jobs["job-0"].updatedAt, `${where}: a written job carries its fields`);
}

test("TC-CO4 a reader during a write sees the old or the new complete snapshot, never a mix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-store-read-"));
  const writer = startWriter(dir);
  const file = join(dir, "relay-fake.json");
  try {
    await waitReady(writer);
    const seqs = new Set();
    for (let i = 0; i < 25; i += 1) {
      const state = JSON.parse(readFileSync(file, "utf8"));
      assertComplete(state, `read ${i}`);
      seqs.add(state.meta.jobSeq);
      await sleep(4);
    }
    assert.ok(seqs.size > 1, "the writer really was writing while the reader read");
  } finally {
    writer.child.kill("SIGKILL");
    await new Promise((resolve) => writer.child.on("exit", resolve));
  }
  assertComplete(JSON.parse(readFileSync(file, "utf8")), "after SIGKILL");
});

test("TC-CO5 SIGKILL mid-write never leaves an unparseable state file", async () => {
  for (const killAfter of [60, 90, 120]) {
    const dir = mkdtempSync(join(tmpdir(), "relay-store-kill-"));
    const writer = startWriter(dir);
    const file = join(dir, "relay-fake.json");
    try {
      await waitReady(writer);
      await sleep(killAfter);
    } finally {
      writer.child.kill("SIGKILL");
      await new Promise((resolve) => writer.child.on("exit", resolve));
    }
    assert.ok(existsSync(file), "the killed writer left a state file");
    assertComplete(JSON.parse(readFileSync(file, "utf8")), `killed after ${killAfter}ms`);
  }
});
