import test from "node:test";
import assert from "node:assert/strict";
import { adapterSurface } from "./fixtures/adapter-surface.ts";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createCore } from "../src/wire.ts";
import { restart, restartHelp } from "../src/adapters/cli/commands/restart.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { seedState, wrapCoreWithState } from "./fixtures/db-state.ts";
import { makeCliIo } from "./fixtures/cli-io.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROMPTS = join(HERE, "..", "src", "infra", "prompts");

function harness({ state = {}, restart = {}, deps = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-restart-"));
  const configDir = join(dir, ".config/agent-relay");
  mkdirSync(configDir, { recursive: true });
  const config = {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    promptsDir: PROMPTS,
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    loopHistoryDir: join(dir, "loops"),
    cli: "agent-relay",
    readEnv: () => ({}),
    envFile: (name) => join(configDir, name),
    stateDb: () => join(configDir, "relay-fake.db"),
    commandDir: () => join(configDir, "relay-fake.cmd"),
  };
  const clock = { now: Date.parse("2026-11-20T02:00:00.000Z") };
  const notices = [];
  const spawned = [];
  const exits = [];
  const adapter = {
    ...adapterSurface(),
    name: "fake",
    chunkLimit: 3500,
    maxWorkers: 2,
    queueDepth: 1,
    worker: "stub",
    piBin: "/bin/true",
    sessionFor: (key) => `fs-${key}`,
    reply: async (inbound, text) => (
      notices.push({ key: inbound.key, text }),
      { messageId: `m-${notices.length}` }
    ),
    postNotice: async (text, options = {}) => (
      notices.push({ key: "notice", text, group: options.group ?? "" }),
      { messageId: `notice-${notices.length}` }
    ),
  };
  const db = openStateDb(":memory:");
  seedState(db, { ...emptyStateLike(), ...state });
  const core = wrapCoreWithState(
    createCore({
      adapter,
      config,
      deps: {
        now: () => clock.now,
        readBootId: () => "b1",
        log: () => {},
        exit: (code) => exits.push(code),
        spawn: (bin, args) => {
          spawned.push({ bin, args });
          return fakeChild();
        },
        ...(Object.keys(restart).length ? { restart } : {}),
        db,
        ...deps,
      },
    }),
    db,
  );
  function logEvents() {
    const dir = join(config.logDir, "fake");
    try {
      return readdirSync(dir)
        .flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n"))
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }

  async function send(command) {
    const dir = config.commandDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `cmd-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(file, JSON.stringify({ ...command, at: new Date(clock.now).toISOString() }));
    await core.drainCommands();
    return JSON.parse(readFileSync(`${file}.result`, "utf8"));
  }
  return { core, config, clock, notices, spawned, exits, dir, adapter, send, logEvents };
}

function emptyStateLike() {
  return {
    cursor: null,
    seen: {},
    convs: {},
    alerts: {},
    jobs: {},
    inbox: [],
    notices: {},
    loops: {},
    meta: { schemaVersion: 5, jobSeq: 0, noticeSeq: 0, loopRoundStamps: [] },
  };
}

function runningJob(id = "job-1") {
  return {
    id,
    status: "running",
    createdAt: "2026-11-20T01:50:00.000Z",
    updatedAt: "2026-11-20T01:59:00.000Z",
    kind: "conversation",
    key: "th-1",
  };
}

// systemd-run exits as soon as systemd owns the job; a double that never reports its
// exit would leave the caller waiting for a process that already succeeded.
function fakeChild({ code = 0, signal = null, silent = false } = {}) {
  const child = {
    on(event, callback) {
      if (!silent && event === "close") setImmediate(() => callback(code, signal));
      return child;
    },
    unref: () => child,
    kill: () => true,
  };
  return child;
}

// The daemon exits on a timer (RESTART_EXIT_DELAY_MS) so the request's receipt lands
// first; a test that asserts the exit waits for it instead of racing it.
async function waitForExit(exits, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!exits.length && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  return exits;
}

// A supervisor double: `calls` records start/stop in order, so a test asserts the
// sequence the CLI drives, not the platform underneath.
function fakeService({
  installed = true,
  active = false,
  calls = [],
  startOk = true,
  stopOk = true,
} = {}) {
  return {
    kind: "systemd",
    async status() {
      return { kind: "systemd", installed, active };
    },
    async start() {
      calls.push("start");
      return startOk ? { ok: true } : { ok: false, error: "start failed" };
    },
    async stop() {
      calls.push("stop");
      return stopOk ? { ok: true } : { ok: false, error: "stop failed" };
    },
    async install() {
      calls.push("install");
      return { ok: true };
    },
    async uninstall() {
      calls.push("uninstall");
      return { ok: true };
    },
  };
}

const noticeText = (notices) =>
  notices
    .filter((item) => item.key === "notice")
    .map((item) => item.text)
    .join("\n");

test("TC-RS1 a running round keeps the request pending and restarts nothing", async () => {
  const { core, notices, spawned, send, logEvents } = harness({
    state: { jobs: { "job-1": runningJob() } },
  });
  const outcome = core.state.restart;
  assert.equal(outcome, undefined);
  const sent = await send({ op: "restart", waitMs: 3_600_000 });
  assert.equal(sent.request, 1);
  assert.equal(core.state.restart.status, "pending");
  assert.equal(await core.checkRestart(), null);
  assert.equal(spawned.length, 0, "nothing is restarted while a round runs");
  const request = logEvents().find((event) => event.event === "restart-request");
  assert.equal(request.request, 1);
  assert.equal(request.replaced, null);
  assert.equal(request.active, 1);
  assert.equal(noticeText(notices), "", "a queued request is not pushed to the user");
});

test("TC-RS2 an idle platform logs the restart and exits 75 for the supervisor", async () => {
  const { core, notices, spawned, exits, send, logEvents } = harness();
  await send({ op: "restart", waitMs: 3_600_000 });
  assert.equal(await core.checkRestart(), "stopping");
  assert.equal(core.state.restart.status, "stopping");
  assert.equal(logEvents().filter((event) => event.event === "restart-stopping").length, 1);
  assert.equal(
    noticeText(notices),
    "",
    "the new instance's boot notice is the receipt, not a second message",
  );
  assert.equal(
    spawned.length,
    0,
    "no systemctl or systemd-run child: the exit code is the contract",
  );
  await waitForExit(exits);
  assert.deepEqual(exits, [75], "75 is what every supervisor pulls back up");
  assert.equal(logEvents().filter((event) => event.event === "restart-exit").length, 1);
});

test("TC-RS3 a newer request replaces the older one: one slot, seq grows, deadline resets", async () => {
  const { core, clock, logEvents, send } = harness();
  await send({ op: "restart", waitMs: 3_600_000 });
  const first = core.state.restart;
  clock.now += 5 * 60_000;
  const sent = await send({ op: "restart", waitMs: 30 * 60_000 });
  assert.equal(sent.request, 2);
  assert.equal(sent.superseded, 1);
  assert.equal(core.state.restart.seq, 2);
  assert.notEqual(core.state.restart.deadlineAt, first.deadlineAt);
  assert.equal(core.state.restart.deadlineAt, "2026-11-20T02:35:00.000Z");
  const requests = logEvents().filter((event) => event.event === "restart-request");
  assert.deepEqual(
    requests.map((event) => [event.request, event.replaced]),
    [
      [1, null],
      [2, 1],
    ],
  );
});

test("TC-RS4 --wait 0 has no deadline and never expires", async () => {
  const { core, clock, spawned, send } = harness();
  await send({ op: "restart", waitMs: 0 });
  assert.equal(core.state.restart.deadlineAt, null);
  clock.now += 7 * 3_600_000;
  assert.equal(core.state.restart.status, "pending");
  assert.equal(spawned.length, 0);
});

test("TC-RS5 a request that never finds an idle platform expires and restarts nothing", async () => {
  const { core, clock, notices, spawned, send } = harness({
    state: { jobs: { "job-1": runningJob() } },
  });
  await send({ op: "restart", waitMs: 60 * 60_000 });
  clock.now += 61 * 60_000;
  assert.equal(await core.checkRestart(), "expired");
  assert.equal(core.state.restart.status, "expired");
  assert.match(noticeText(notices), /^E6001:.* Restart failed$/m);
  assert.ok(
    notices.some((item) => item.group === "system"),
    "expiry goes to the system group",
  );
  assert.equal(spawned.length, 0);
});

test("TC-RS6 a round that finished inside the settle window still blocks the restart", async () => {
  const { core, clock, spawned, send } = harness({
    state: {
      jobs: { "job-1": { ...runningJob(), status: "done", updatedAt: "2026-11-20T02:00:05.000Z" } },
    },
  });
  await send({ op: "restart", waitMs: 3_600_000 });
  assert.equal(
    await core.checkRestart(),
    null,
    "a reply that is still on its way out holds the restart",
  );
  clock.now += 20_000;
  assert.equal(await core.checkRestart(), "stopping");
  assert.equal(spawned.length, 0, "the restart is an exit code, not a spawned unit");
});

test("TC-RS7 cancel drops a pending request and refuses one already stopping", async () => {
  const { core, notices, send, logEvents } = harness();
  const pending = await send({ op: "restart", waitMs: 3_600_000 });
  assert.equal(pending.request, 1);
  const cancelled = await send({ op: "restart-cancel" });
  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(core.state.restart.status, "cancelled");
  assert.equal(await core.checkRestart(), null);
  assert.equal(logEvents().filter((event) => event.event === "restart-cancel").length, 1);
  assert.equal(noticeText(notices), "", "cancelling is the caller's own action");

  await send({ op: "restart", waitMs: 3_600_000 });
  await core.checkRestart();
  const refused = await send({ op: "restart-cancel" });
  assert.equal(refused.refused, "already-stopping");
});

test("TC-RS8 a request that arrives during a restart becomes the next one", async () => {
  const { core, send } = harness();
  await send({ op: "restart", waitMs: 3_600_000 });
  await core.checkRestart();
  assert.equal(core.state.restart.status, "stopping");
  const sent = await send({ op: "restart", waitMs: 3_600_000 });
  assert.equal(sent.request, 2);
  assert.equal(sent.superseded, 1);
  assert.equal(core.state.restart.status, "pending");
});

test("TC-RS9b a service restart closes the slot and posts N1002 when boot id is unchanged", async () => {
  // The boot id survives a service restart, so N1001 does not fire; N1002 is the
  // success receipt, and the slot still has to close or `restart status` sticks.
  const { core, notices, logEvents, send } = harness({
    state: {
      meta: {
        schemaVersion: 5,
        jobSeq: 0,
        noticeSeq: 0,
        loopRoundStamps: [],
        bootNotice: { bootId: "b1", at: "2026-11-20T01:00:00.000Z" },
      },
    },
  });
  await send({ op: "restart", waitMs: 3_600_000, reason: "deploy" });
  await core.checkRestart();
  assert.equal(core.state.restart.status, "stopping");
  assert.equal(await core.onReady(), false, "no boot notice: the boot id did not change");
  assert.equal(core.state.restart.status, "done");
  assert.equal(logEvents().filter((event) => event.event === "restart-done").length, 1);
  assert.match(noticeText(notices), /^N1002:.* Relay restarted$/m);
  assert.ok(
    notices.some(
      (item) =>
        item.group === "system" &&
        /request 1/.test(item.text ?? "") &&
        /reason deploy/.test(item.text ?? ""),
    ),
  );
  assert.doesNotMatch(noticeText(notices), /N1001/);
});

test("TC-RS9 the boot notice and N1002 both fire when a requested restart lands on a new boot id", async () => {
  const { core, notices, send } = harness();
  await send({ op: "restart", waitMs: 3_600_000 });
  await core.checkRestart();
  assert.equal(await core.onReady(), true);
  assert.match(noticeText(notices), /^N1002:.* Relay restarted$/m);
  assert.match(noticeText(notices), /^N1001:.* Relay started$/m);
  assert.equal(core.state.restart.status, "done");
});

test("TC-RS23 op stop flushes and exits 0: down without a supervisor leaves through the front door", async () => {
  const { exits, send } = harness();
  const sent = await send({ op: "stop" });
  assert.equal(sent.ok, true);
  assert.deepEqual(exits, [0], "a plain exit 0 — no supervisor pulls that up, and nothing should");
});

async function runCli(argv, config, deps) {
  const cli = makeCliIo();
  await restart.handle(argv, config, { ...deps, io: cli.io });
  return { code: cli.code(), out: cli.out.join(""), err: cli.err.join("") };
}

test("TC-RS12 a refused wait value never reaches a daemon", async () => {
  const { config } = harness();
  const sent = [];
  const result = await runCli(["--wait", "soon"], config, {
    sendCommand: async (c, cmd) => (sent.push(cmd), { delivered: true, result: { request: 1 } }),
  });
  assert.equal(result.code, 3);
  assert.match(result.err, /refused: wait-invalid/);
  assert.equal(sent.length, 0);
});

test("TC-RS13 a daemon that predates the verb is restarted through the service, and a refusal stays a refusal", async () => {
  const { config } = harness();
  const calls = [];
  const old = await runCli([], config, {
    sendCommand: async () => ({
      delivered: true,
      result: { ok: false, refused: "unknown-command" },
    }),
    service: fakeService({ calls }),
  });
  assert.equal(old.code, 1);
  assert.match(old.out, /slack: daemon too old for this verb; service restarted/);
  assert.deepEqual(calls, ["stop", "start"], "the old daemon cannot drain: stop, then start");

  const refused = await runCli([], config, {
    sendCommand: async () => ({
      delivered: true,
      result: { ok: false, refused: "already-stopping" },
    }),
    service: fakeService({ calls }),
  });
  assert.equal(refused.code, 3);
  assert.match(refused.out, /slack: refused: already-stopping/);
});

test("TC-RS13b cancelling nothing is a no-op, not a refusal", async () => {
  const { config } = harness();
  const result = await runCli(["cancel"], config, {
    sendCommand: async () => ({
      delivered: true,
      result: { ok: false, refused: "nothing-pending" },
    }),
  });
  assert.equal(result.code, 0);
  assert.match(result.out, /slack: nothing pending/);
});

test("TC-RS14 status asks the daemon for the slot, and cancel goes through the daemon", async () => {
  const { config } = harness();
  const slot = {
    seq: 7,
    status: "pending",
    requestedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
    deadlineAt: new Date(Date.now() + 57 * 60_000).toISOString(),
  };
  const asked = [];
  const status = await runCli(["status"], config, {
    sendCommand: async (c, cmd) => (
      asked.push(cmd),
      { delivered: true, result: { ok: true, restart: slot } }
    ),
  });
  assert.deepEqual(
    asked,
    [{ op: "restart-status" }],
    "the slot is the daemon's, not a snapshot the CLI reads itself",
  );
  assert.match(status.out, /slack: request 7 pending, 3 min waited, deadline /);

  const cancelled = await runCli(["cancel"], config, {
    sendCommand: async () => ({
      delivered: true,
      result: { ok: true, request: 7, outcome: "cancelled" },
    }),
  });
  assert.equal(cancelled.code, 0);
  assert.match(cancelled.out, /slack: cancelled \(request 7\)/);

  const down = await runCli(["cancel"], config, {
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(down.code, 1);
  assert.match(down.out, /slack: daemon not running; nothing to cancel/);
});

test("TC-RS14b status renders every slot the daemon can hold, and says when there is none", async () => {
  const { config } = harness();
  const now = Date.parse("2026-11-20T02:00:00.000Z");
  const run = (restart) =>
    runCli(["status"], config, {
      nowMs: now,
      sendCommand: async () => ({ delivered: true, result: { ok: true, restart } }),
    });
  assert.match((await run(null)).out, /^slack: nothing pending$/m);
  assert.match(
    (await run({ seq: 3, status: "stopping", waitedMs: 120_000 })).out,
    /^slack: request 3 stopping, 2 min waited$/m,
  );
  assert.match(
    (await run({ seq: 4, status: "done", waitedMs: 300_000, finishedJobs: 2 })).out,
    /^slack: request 4 done, 5 min waited, 2 round\(s\) finished$/m,
  );
  assert.match((await run({ seq: 5, status: "expired" })).out, /^slack: request 5 expired$/m);
  assert.match(
    (await run({ seq: 6, status: "pending", requestedAt: "2026-11-20T01:00:00.000Z" })).out,
    /^slack: request 6 pending, 60 min waited, no deadline$/m,
  );
  const offline = await runCli(["status"], config, {
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(offline.code, 1);
  assert.match(offline.out, /^slack: daemon not running; no restart to report$/m);
  const refused = await runCli(["status"], config, {
    sendCommand: async () => ({ delivered: true, result: { ok: false, refused: "failed" } }),
  });
  assert.equal(refused.code, 3);
  assert.match(refused.err, /refused: failed/);
});

test("TC-RS15 a requested restart posts N1002 then N1001 on a new boot, both in the system group and in English", async () => {
  const { core, notices, send } = harness();
  await send({ op: "restart", waitMs: 3_600_000 });
  await core.checkRestart();
  await core.onReady();
  const rows = notices.filter((item) => item.key === "notice");
  assert.equal(rows.length, 2, "restart-complete then boot");
  assert.match(rows[0].text, /^N1002:.* Relay restarted/m);
  assert.match(rows[1].text, /^N1001:.* Relay started/m);
  for (const row of rows) assert.equal(row.group, "system");
  for (const row of rows) assert.doesNotMatch(row.text, /[\u4e00-\u9fff]/);

  const templates = readdirSync(join(PROMPTS, "messages")).filter((name) =>
    name.startsWith("restart-"),
  );
  assert.deepEqual(templates, [], "restart expiry and failure are codes now, not templates");
  assert.match(
    readFileSync(join(PROMPTS, "messages", "restart.md"), "utf8"),
    /interrupted by a restart/,
    "the resume prompt is the only message template left",
  );
});

test("TC-RS16 the help says the command returns before the restart happens", () => {
  const text = restartHelp("restart");
  assert.match(text, /returns as soon as the request is queued; the waiting happens in the daemon/);
  assert.doesNotMatch(text, /[\u4e00-\u9fff]/);
});

test("TC-RS18 a request that never reached the daemon starts the service, or refuses without a trigger", async () => {
  const { config } = harness();
  const calls = [];
  const withService = await runCli([], config, {
    sendCommand: async () => ({ delivered: false }),
    service: fakeService({ calls }),
  });
  assert.equal(withService.code, 1);
  assert.match(withService.out, /slack: daemon not running; service started/);
  assert.deepEqual(calls, ["start"], "no daemon means start, never a transient unit");

  const sent = [];
  const without = await runCli([], config, {
    sendCommand: async (c, command) => (sent.push(command), { delivered: false }),
    service: fakeService({ installed: false }),
  });
  assert.equal(without.code, 3);
  assert.match(without.out, /slack: refused: no-supervisor — nothing would pull the daemon back/);
  assert.match(without.err, /agent-relay service install/);
  assert.deepEqual(sent, [], "a daemon that would not come back is never asked to exit 75");

  const forced = await runCli(["--no-trigger"], config, {
    sendCommand: async () => ({ delivered: false }),
    service: fakeService({ installed: false }),
  });
  assert.equal(forced.code, 1);
  assert.match(
    forced.out,
    /slack: daemon not running; no service installed — run `agent-relay up`/,
  );
});

test("TC-RS19 an answer without a request id is a refusal, not 'queued (request undefined)'", async () => {
  const { config } = harness();
  const seen = [];
  const ok = await runCli([], config, {
    sendCommand: async (c, command) => (
      seen.push(command),
      { delivered: true, result: { ok: true, request: 2, superseded: 1 } }
    ),
    service: fakeService(),
  });
  assert.equal(ok.code, 0);
  assert.match(ok.out, /slack: superseded \(request 2 replaced 1\)/);
  const broken = await runCli([], config, {
    sendCommand: async () => ({ delivered: true, result: { ok: false } }),
    service: fakeService(),
  });
  assert.equal(broken.code, 3);
  assert.match(broken.out, /slack: refused: failed/);
});

test("TC-RS22 without a trigger the request is refused before the daemon ever sees it", async () => {
  const { config } = harness();
  const sent = [];
  const result = await runCli([], config, {
    sendCommand: async (c, command) => (
      sent.push(command),
      { delivered: true, result: { ok: true, request: 1 } }
    ),
    service: fakeService({ installed: false }),
  });
  assert.equal(result.code, 3);
  assert.match(result.out, /slack: refused: no-supervisor/);
  assert.deepEqual(sent, [], "the daemon is not asked to exit 75 when nothing would pull it back");

  const forced = await runCli(["--no-trigger"], config, {
    sendCommand: async (c, command) => (
      sent.push(command),
      { delivered: true, result: { ok: true, request: 2 } }
    ),
    service: fakeService({ installed: false }),
  });
  assert.equal(forced.code, 0);
  assert.match(forced.out, /slack: queued \(request 2\)/);
  assert.equal(sent.length, 1, "--no-trigger is the escape hatch for a foreign supervisor");
});

test("TC-RS20 the internal executor flags are gone: --execute is an unknown option", async () => {
  const { config } = harness();
  const result = await runCli(
    ["--execute", "--unit", "agent-relay@fake", "--request", "3"],
    config,
    {},
  );
  assert.equal(result.code, 3);
  assert.match(result.err, /unknown option/);
  assert.doesNotMatch(result.err, /no-unit/);
});

test("TC-RS21 cancel distinguishes an old daemon, a refusal and an ok:false answer", async () => {
  const { config } = harness();
  const old = await runCli(["cancel"], config, {
    sendCommand: async () => ({
      delivered: true,
      result: { ok: false, refused: "unknown-command" },
    }),
  });
  assert.equal(old.code, 1);
  assert.match(old.out, /slack: old daemon; nothing to cancel/);

  const refused = await runCli(["cancel"], config, {
    sendCommand: async () => ({
      delivered: true,
      result: { ok: false, refused: "already-stopping" },
    }),
  });
  assert.equal(refused.code, 3);
  assert.match(refused.out, /slack: refused: already-stopping/);

  const bare = await runCli(["cancel"], config, {
    sendCommand: async () => ({ delivered: true, result: { ok: false } }),
  });
  assert.equal(bare.code, 3);
  assert.match(bare.out, /slack: refused: failed/);

  const threw = await runCli(["cancel"], config, {
    sendCommand: async () => {
      throw new Error("no command dir");
    },
  });
  assert.equal(threw.code, 1);
  assert.match(threw.out, /slack: daemon not running; nothing to cancel/);
});

test("TC-RS22 status survives a daemon that cannot take the question", async () => {
  const { config } = harness();
  const { code, out } = await runCli(["status"], config, {
    sendCommand: async () => {
      throw new Error("no command dir");
    },
  });
  assert.equal(code, 1);
  assert.match(out, /slack: daemon not running; no restart to report/);
});

function upgradeHost(calls) {
  let installed = "0.2.0";
  return {
    runningVersion: "0.2.0",
    installedVersion: () => installed,
    latestRelease: async () => ({ tag: "v0.3.0", prerelease: false, draft: false }),
    supervised: async () => true,
    backupState: () => "/backups/relay-0.2.0.db",
    installRelease: async (version) => {
      calls.push(version);
      installed = version;
      return { ok: true };
    },
    refreshService: async () => ({ ok: true }),
  };
}

test("TC-RS27 an auto-upgrade restart posts N1003 with both versions instead of N1002", async () => {
  const calls = [];
  const { core, notices, logEvents } = harness({
    state: {
      jobs: { "job-1": { ...runningJob(), status: "scheduled" } },
      meta: {
        schemaVersion: 5,
        jobSeq: 0,
        noticeSeq: 0,
        loopRoundStamps: [],
        bootNotice: { bootId: "b1", at: "2026-11-20T01:00:00.000Z" },
      },
    },
    deps: { upgradeHost: upgradeHost(calls) },
  });
  assert.equal(await core.checkUpgrade(), "restarting");
  assert.deepEqual(calls, ["0.3.0"]);
  assert.equal(core.state.restart.status, "pending");
  assert.equal(core.state.restart.waitMs, 0);
  assert.equal(await core.checkRestart(), "stopping");
  await core.onReady();
  assert.equal(core.state.restart.status, "done");
  assert.match(noticeText(notices), /^N1003:.* Relay upgraded$/m);
  assert.doesNotMatch(noticeText(notices), /N1002/);
  assert.ok(
    notices.some((item) => item.group === "system" && /v0\.2\.0 -> v0\.3\.0/.test(item.text ?? "")),
  );
  assert.equal(logEvents().filter((event) => event.event === "upgrade-restart").length, 1);
});

test("TC-RS28 running and queued jobs hold an auto-upgrade back, and no host means off", async () => {
  for (const status of ["running", "queued"]) {
    const calls = [];
    const { core } = harness({
      state: { jobs: { "job-1": { ...runningJob(), status } } },
      deps: { upgradeHost: upgradeHost(calls) },
    });
    assert.equal(await core.checkUpgrade(), "waiting", status);
    assert.deepEqual(calls, []);
  }
  assert.equal(await harness().core.checkUpgrade(), "off");
});
