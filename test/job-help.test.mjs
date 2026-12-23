import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleJobCommand, handleScheduleCommand, JOB_ACTIONS } from "../src/cli/cli.mjs";
import { JOB_VERBS, jobHelp, scheduleHelp } from "../src/domain/jobs/help.mjs";

function makeConfig() {
  const dir = mkdtempSync(join(tmpdir(), "relay-jobhelp-"));
  const configDir = join(dir, ".config/agent-relay");
  return {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    stateFile: () => join(configDir, "relay-fake.json"),
    commandDir: () => join(configDir, "relay-fake.cmd"),
  };
}

async function run(argv, config, sent = [], { result = null } = {}) {
  const out = [];
  const write = (chunk) => (out.push(String(chunk)), true);
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = write;
  process.stderr.write = write;
  process.exitCode = 0;
  const dispatch = async (cfg, command) => (sent.push({ command }), result ? { delivered: true, result } : { delivered: true, result: { ok: true } });
  try {
    await handleJobCommand(argv, config, () => {}, { sendCommand: dispatch, env: {} });
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { code, out: out.join("") };
}

test("TC-JH1 the job page lists every verb and the timing rules", async () => {
  const config = makeConfig();
  for (const argv of [[], ["--help"], ["-h"]]) {
    const { code, out } = await run(argv, config);
    assert.equal(code, 0, `${argv.join(" ") || "(bare)"} is a success`);
    for (const { usage } of JOB_VERBS) assert.ok(out.includes(usage), `missing usage: ${usage}`);
    assert.match(out, /limits:/);
    assert.match(out, /RUNAWAY_PER_HOUR/);
    assert.match(out, /exit:/);
    assert.match(out, /handle the notice, don.t carry on with the task/);
    assert.doesNotMatch(out, /[\u4e00-\u9fff]/);
  }
});

test("TC-JH2 one page per command, and no help verb survives", async () => {
  const config = makeConfig();
  const sent = [];
  const page = await run(["cancel", "--help"], config, sent);
  assert.equal(page.code, 0);
  assert.match(page.out, /job cancel <job-id>/);
  assert.match(page.out, /job restart <job-id>/, "one page carries every action");
  assert.equal(sent.length, 0, "asking for help dispatches nothing");
  const removed = await run(["help", "cancel"], config, sent);
  assert.equal(removed.code, 3);
  assert.match(removed.out, /refused: unknown-verb/);
  assert.match(removed.out, /hint: agent-relay --help/);
  assert.equal(sent.length, 0);
});

test("TC-JH2b schedule help keeps the body on stdin and spells out the values it accepts", () => {
  const overview = scheduleHelp();
  assert.match(overview, /12 self-started rounds per key per hour/);
  assert.match(overview, /refused:<reason>/);
  assert.match(overview, /stdin to EOF, at least 1 byte and at most 8 KiB/);
  assert.match(overview, /90s, 30m, 1\.5h, 1d/);
  assert.match(overview, /0m means now/);
  assert.match(overview, /unique for good/);
  assert.match(overview, /steer this body into a round already running/);
  assert.match(overview, /default 6h/);
  assert.match(overview, /AGENT_RELAY_CONVERSATION_ID or AGENT_RELAY_LOOP_ROUND_ID/);
  assert.match(overview, /example:/);
  assert.doesNotMatch(overview, /--key /, "schedule has no conversation key flag");
  assert.doesNotMatch(overview, /--conversation/, "target comes from the environment, not a flag");
  assert.doesNotMatch(overview, /--loop-round/, "target comes from the environment, not a flag");
  assert.doesNotMatch(overview, /--platform/, "the platform comes from the daemon, never from a flag");
  assert.doesNotMatch(overview, /do not exist/);
});

test("TC-JH3 bare job is its page, and an unknown verb is refused with the hint", async () => {
  const config = makeConfig();
  const sent = [];
  const bare = await run([], config, sent);
  assert.equal(bare.code, 0, "a bare command answers with its page");
  assert.match(bare.out, /agent-relay job —/);
  assert.equal((await run(["--help"], config, sent)).code, 0);
  const removed = await run(["help", "list"], config, sent);
  assert.equal(removed.code, 3);
  assert.match(removed.out, /refused: unknown-verb/);
  const unknown = await run(["frobnicate"], config, sent);
  assert.equal(unknown.code, 3);
  assert.match(unknown.out, /refused: unknown-verb/);
  assert.match(unknown.out, /hint: agent-relay --help/);
  assert.equal(sent.length, 0);
});

test("TC-JH5 schedule takes --help as a question, not as a create", async () => {
  const config = makeConfig();
  const out = [];
  const write = (chunk) => (out.push(String(chunk)), true);
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = write;
  process.stderr.write = write;
  process.exitCode = 0;
  const sent = [];
  const dispatch = async (cfg, command) => (sent.push({ command }), { delivered: true });
  let code = null;
  try {
    await handleScheduleCommand(["--help"], config, () => {}, { sendCommand: dispatch, env: {} });
    code = process.exitCode;
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    process.exitCode = 0;
  }
  assert.equal(code, 0);
  assert.equal(out.join(""), scheduleHelp(), "--help answers with the schedule help");
  assert.doesNotMatch(out.join(""), /agent-relay serve/, "not the global usage");
  assert.equal(sent.length, 0, "nothing was created");
});

test("TC-JH4 the job page and the dispatch table hold the same verbs", () => {
  const helpVerbs = JOB_VERBS.map((entry) => entry.verb);
  assert.deepEqual([...JOB_ACTIONS].sort(), helpVerbs.sort());
  assert.equal(helpVerbs.includes("help"), false, "help is a flag, not a verb");
  const page = jobHelp();
  for (const verb of helpVerbs) assert.ok(page.includes(`job ${verb}`), `${verb} is on the page`);
});

function stateWith(jobs) {
  const config = makeConfig();
  mkdirSync(config.configDir, { recursive: true });
  writeFileSync(config.stateFile(), JSON.stringify({ jobs }));
  return config;
}

test("TC-RD3 redeliver passes the target through and reports what the daemon did", async () => {
  const config = stateWith({
    "job-9": { id: "job-9", key: "th-abc", status: "failed", error: "reply-failed", answer: "answer", updatedAt: "2026-11-08T12:36:14.000Z" },
  });
  const sent = [];
  const { code, out } = await run(["redeliver", "th-abc"], config, sent, {
    result: { ok: true, job: "job-9", key: "th-abc", outcome: "delivered" },
  });
  assert.equal(code, 0);
  assert.match(out, /redelivered/);
  assert.deepEqual(sent, [{ command: { op: "redeliver", job: "th-abc" } }], "the key goes to the daemon, which resolves it against the live jobs");
});

test("TC-RD3b a job id may be given instead of the conversation key", async () => {
  const config = stateWith({
    "job-9": { id: "job-9", key: "th-abc", status: "failed", answer: "answer", updatedAt: "2026-11-08T12:36:14.000Z" },
  });
  const sent = [];
  const { code } = await run(["redeliver", "job-9"], config, sent, {
    result: { ok: true, job: "job-9", key: "th-abc", outcome: "delivered" },
  });
  assert.equal(code, 0);
  assert.equal(sent[0].command.job, "job-9");
});

test("TC-RD3c a redelivery the platform did not take is not printed as delivered", async () => {
  const config = makeConfig();
  const sent = [];
  const retrying = await run(["redeliver", "th-abc"], config, sent, { result: { ok: true, job: "job-9", key: "th-abc", outcome: "retrying" } });
  assert.equal(retrying.code, 0);
  assert.match(retrying.out, /redelivery retrying/, "a retry scheduled is not a delivery");

  const refused = await run(["redeliver", "th-abc"], config, sent, { result: { ok: false, refused: "delivery-failed" } });
  assert.equal(refused.code, 3);
  assert.match(refused.out, /refused: delivery-failed/);
});

test("TC-RD4 nothing to resend is the daemon's refusal, not a local guess", async () => {
  const config = stateWith({
    "job-9": { id: "job-9", key: "th-abc", status: "done", updatedAt: "2026-11-08T12:36:14.000Z" },
  });
  const sent = [];
  const { code, out } = await run(["redeliver", "th-abc"], config, sent, {
    result: { ok: false, refused: "nothing-to-redeliver" },
  });
  assert.equal(code, 3);
  assert.match(out, /refused: nothing-to-redeliver/);
  assert.equal(sent.length, 1, "the CLI asks the daemon; only the daemon knows whether the body is still there");
});

test("TC-SJ19 schedule needs the daemon's env and has no platform flag", async () => {
  const config = makeConfig();
  const out = [];
  const write = (chunk) => (out.push(String(chunk)), true);
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = write;
  process.stderr.write = write;
  process.exitCode = 0;
  let code = null;
  try {
    await handleScheduleCommand(["--name", "n1"], config, () => {}, { env: {} });
    code = process.exitCode;
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    process.exitCode = 0;
  }
  assert.equal(code, 3, "a schedule outside a daemon turn is refused");
  assert.match(out.join(""), /refused: bad-platform/);
  assert.doesNotMatch(scheduleHelp(), /--platform/, "no flag can carry a platform");
});

test("TC-SJ21 schedule without a row id in the env is refused as missing-target", async () => {
  const config = makeConfig();
  const sent = [];
  const dispatch = async (_cfg, command) => (sent.push(command), { delivered: true, result: { ok: true } });
  const out = [];
  const write = (chunk) => (out.push(String(chunk)), true);
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = write;
  process.stderr.write = write;
  process.exitCode = 0;
  try {
    await handleScheduleCommand(["--name", "n1"], config, () => {}, {
      sendCommand: dispatch,
      env: { AGENT_RELAY_PLATFORM: "slack" },
    });
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    process.exitCode = 0;
  }
  assert.match(out.join(""), /refused: missing-target/);
  assert.equal(sent.length, 0);
});
