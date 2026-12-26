import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleLoopCommand, listLoopRows, formatLoopRows, doctorLoopRows } from "../src/cli.mjs";
import { emptyState } from "../src/state/schema.mjs";
import { writeJsonAtomic } from "../src/shared/json.mjs";
import { appendRound } from "../src/loops/history.mjs";
import { openStateDb } from "../src/state/db.mjs";

function makeConfig(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-loopcli-"));
  const configDir = join(dir, ".config/agent-relay");
  return {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    loopHistoryDir: join(configDir, "loops"),
    stateFile: () => join(configDir, "relay-fake.json"),
    stateDb: () => join(configDir, "relay-slack.db"),
    commandDir: () => join(configDir, "relay-fake.cmd"),
    ...overrides,
  };
}

function promptFileFor(config, id, text = "check CI\n") {
  const file = join(config.configDir, "prompts", "loops", id, "prompt.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

// The DB is the truth: loop-list is answered by the daemon. This stub is that daemon; seed replaces its content.
const DAEMON = new WeakMap();
function seed(config, loops) {
  DAEMON.set(config, loops);
  writeJsonAtomic(config.stateFile(), { ...emptyState(), loops });
}

function loopOf(overrides = {}) {
  return {
    id: "loop-slack-1",
    prompt: "check CI",
    cron: "*/30 * * * *",
    state: "armed",
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    createdBy: "k",
    lastRunAt: null,
    lastRunId: null,
    lastRound: 0,
    lastMessageId: null,
    lastOutcome: null,
    lastSkipAt: null,
    failStreak: 0,
    ...overrides,
  };
}

async function run(argv, config, sent = [], env = {}, daemon = {}) {
  const out = [];
  const write = (chunk) => (out.push(String(chunk)), true);
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = write;
  process.stderr.write = write;
  process.exitCode = 0;
  const dispatch = async (cfg, command) => {
    // The  once first; it's not the action under test, so it isn't counted
    if (command?.op !== "loop-list") sent.push({ command });
    if (daemon.answer) return daemon.answer(command);
    if (command?.op === "loop-list") return { delivered: true, result: { ok: true, loops: DAEMON.get(config) ?? {} } };
    return { delivered: true, result: { ok: true } };
  };
  try {
    await handleLoopCommand(argv, config, () => {}, { sendCommand: dispatch, env });
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { code, out: out.join("") };
}

test("TC-LC1 create validates before dispatch and sends only the id, never a prompt", async () => {
  const config = makeConfig();
  seed(config, {});
  const sent = [];
  promptFileFor(config, "watch-slack");
  const ok = await run(["create", "--bot", "pi", "--cron", "*/30 * * * *", "--slug", "watch"], config, sent);
  assert.equal(ok.code, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].command.op, "loop-create");
  assert.equal(sent[0].command.id, "watch-slack");
  assert.equal(sent[0].command.promptFile, undefined);
  assert.equal(sent[0].command.prompt, undefined);
  assert.equal(sent[0].command.cron, "*/30 * * * *");
  assert.equal(sent[0].command.botId, "pi");

  const noBot = await run(["create", "--cron", "*/30 * * * *", "--slug", "watch"], config, sent);
  assert.equal(noBot.code, 3);
  assert.match(noBot.out, /refused: bot-required/);

  const small = await run(["create", "--bot", "pi", "--every", "5m", "--slug", "watch"], config, sent);
  assert.equal(small.code, 3);
  assert.match(small.out, /refused: cron-required/);

  promptFileFor(config, "probe-slack", "p\n");
  const droppedFlag = await run(["create", "--bot", "pi", "--cron", "0 9 * * *", "--slug", "probe", "--no-thread"], config, sent);
  assert.notEqual(droppedFlag.code, 0, "the thread flag is gone, so the loop CLI refuses it");
  assert.equal(sent.length, 1);
});

test("TC-LC2 the platform comes from AGENT_RELAY_PLATFORM and a valid loop id is owned by the one daemon", async () => {
  const config = makeConfig();
  seed(config, { "loop-slack-3": loopOf({ id: "loop-slack-3", lastRunAt: new Date().toISOString() }) });
  const sent = [];
  const env = { AGENT_RELAY_PLATFORM: "slack" };
  promptFileFor(config, "probe-slack");
  const created = await run(["create", "--bot", "pi", "--cron", "*/30 * * * *", "--slug", "probe"], config, sent, env);
  assert.equal(created.code, 0);
  const paused = await run(["pause", "loop-slack-3"], config, sent, {});
  assert.equal(paused.code, 0);
  assert.deepEqual(sent.at(-1).command, { op: "loop-state", id: "loop-slack-3", state: "paused" });
});

test("TC-LC3 an unknown or deleted loop is refused instead of dispatched", async () => {
  const config = makeConfig();
  seed(config, { "loop-slack-1": loopOf(), "loop-slack-2": loopOf({ id: "loop-slack-2", state: "deleted" }) });
  const sent = [];
  const missing = await run(["pause", "loop-slack-9"], config, sent);
  assert.equal(missing.code, 3);
  assert.match(missing.out, /refused: not-found/);
  const deleted = await run(["resume", "loop-slack-2"], config, sent);
  assert.equal(deleted.code, 3);
  const badId = await run(["pause", "loop-slack-x"], config, sent);
  assert.equal(badId.code, 3);
  assert.match(badId.out, /refused: bad-loop-id/);
  assert.equal(sent.length, 0);
});

test("TC-LC4 the loop ceiling is enforced before dispatch", async () => {
  const config = makeConfig();
  const loops = {};
  for (let i = 1; i <= 20; i += 1) loops[`loop-slack-${i}`] = loopOf({ id: `loop-slack-${i}` });
  seed(config, loops);
  const sent = [];
  promptFileFor(config, "over-slack");
  const refused = await run(["create", "--bot", "pi", "--cron", "*/30 * * * *", "--slug", "over"], config, sent);
  assert.equal(refused.code, 3);
  assert.match(refused.out, /refused: too-many-loops/);
  assert.equal(sent.length, 0);
});

test("TC-LC5 list sorts by id, marks overdue loops and hides a leftover deleted row", () => {
  const config = makeConfig();
  const stale = new Date(Date.now() - 40 * 60_000).toISOString();
  seed(config, {
    "loop-slack-1": loopOf({ id: "loop-slack-1", lastRunAt: stale, lastOutcome: "ok", lastRound: 4 }),
    "loop-slack-2": loopOf({ id: "loop-slack-2", state: "deleted" }),
    "loop-slack-3": loopOf({ id: "loop-slack-3", cron: "0 13 * * *" }),
  });
  const rows = listLoopRows(config, { loops: DAEMON.get(config) });
  assert.deepEqual(rows.map((row) => row.id), ["loop-slack-1", "loop-slack-3"]);
  assert.equal(rows.find((row) => row.id === "loop-slack-1").overMs > 5 * 60_000, true);
  const lines = formatLoopRows(rows);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^loop-slack-1\tarmed\tcron \*\/30 \* \* \* \*\t.*overdue \d+m\tok\t\S+\/prompts\/loops\/loop-slack-1\/prompt\.md$/);
  assert.match(lines[1], /cron 0 13 \* \* \*/);
});

test("TC-LC6 log and show-run read the round history, and show prints the definition", async () => {
  const config = makeConfig();
  seed(config, { "loop-slack-1": loopOf({ lastRound: 2, lastOutcome: "ok", lastRunId: "loop-slack-1-r2", failStreak: 1 }) });
  appendRound(config.loopHistoryDir, "loop-slack-1", { runId: "loop-slack-1-r1", at: "2026-11-06T00:00:00.000Z", trigger: "tick", outcome: "ok", messageId: "m1", output: "first round" });
  appendRound(config.loopHistoryDir, "loop-slack-1", { runId: "loop-slack-1-r2", at: "2026-11-06T00:30:00.000Z", trigger: "manual", outcome: "failed", error: "no-message-id", messageId: null, output: "second round" });
  const logged = await run(["log", "loop-slack-1"], config);
  assert.equal(logged.code, 0);
  assert.match(logged.out, /loop-slack-1-r2.*manual\tfailed\tno-message-id/);
  assert.ok(logged.out.indexOf("loop-slack-1-r2") < logged.out.indexOf("loop-slack-1-r1"));
  const shown = await run(["show-run", "loop-slack-1-r1"], config);
  assert.match(shown.out, /first round/);
  const missingRun = await run(["show-run", "loop-slack-1-r9"], config);
  assert.equal(missingRun.code, 3);
  const definition = await run(["show", "loop-slack-1"], config);
  assert.match(definition.out, /id: loop-slack-1/);
  assert.match(definition.out, /rounds: 2 {2}last: ok {2}streak: 1/);
  assert.match(definition.out, /prompt-file: \S+\/prompts\/loops\/loop-slack-1\/prompt\.md/);
});

test("TC-LC7 run and update dispatch the right commands after validation", async () => {
  const config = makeConfig();
  seed(config, { "loop-slack-1": loopOf() });
  const sent = [];
  const manual = await run(["run", "loop-slack-1"], config, sent);
  assert.equal(manual.code, 0);
  assert.deepEqual(sent.at(-1).command, { op: "loop-run", id: "loop-slack-1" });
  const updated = await run(["update", "loop-slack-1", "--cron", "0 */2 * * *"], config, sent);
  assert.equal(updated.code, 0);
  assert.deepEqual(sent.at(-1).command, { op: "loop-update", id: "loop-slack-1", cron: "0 */2 * * *" });
  const bad = await run(["update", "loop-slack-1", "--every", "1m"], config, sent);
  assert.equal(bad.code, 3);
  assert.match(bad.out, /refused: cron-required/);
  const deleted = await run(["delete", "loop-slack-1"], config, sent);
  assert.equal(deleted.code, 0);
  assert.deepEqual(sent.at(-1).command, { op: "loop-delete", id: "loop-slack-1" });
});

test("TC-LC8 a cron schedule validates, dispatches and shows up in list and show", async () => {
  const config = makeConfig();
  seed(config, {});
  const sent = [];
  promptFileFor(config, "digest-slack");
  const created = await run(["create", "--bot", "pi", "--cron", "0 13 * * *", "--slug", "digest"], config, sent);
  assert.equal(created.code, 0);
  assert.equal(sent.at(-1).command.cron, "0 13 * * *");
  assert.equal(sent.at(-1).command.every, undefined);
  assert.equal(sent.at(-1).command.loopAt, undefined);

  const bad = await run(["create", "--bot", "pi", "--cron", "0 13 * *", "--slug", "digest"], config, sent);
  assert.equal(bad.code, 3);
  assert.match(bad.out, /refused: bad-cron/);
  const never = await run(["create", "--bot", "pi", "--cron", "0 0 30 2 *", "--slug", "digest"], config, sent);
  assert.equal(never.code, 3);
  assert.match(never.out, /refused: never-fires/);
  const both = await run(["create", "--bot", "pi", "--every", "30m", "--cron", "0 13 * * *", "--slug", "digest"], config, sent);
  assert.equal(both.code, 3);
  assert.match(both.out, /refused: cron-required/);

  seed(config, { "loop-slack-1": loopOf({ id: "loop-slack-1", cron: "*/30 * * * *" }) });
  const updated = await run(["update", "loop-slack-1", "--cron", "*/10 * * * *"], config, sent);
  assert.equal(updated.code, 0);
  assert.deepEqual(sent.at(-1).command, { op: "loop-update", id: "loop-slack-1", cron: "*/10 * * * *" });

  seed(config, { "loop-slack-1": loopOf({ id: "loop-slack-1", cron: "0 13 * * *" }) });
  const rows = listLoopRows(config, { loops: DAEMON.get(config) });
  assert.equal(rows[0].schedule, "cron 0 13 * * *");
  assert.ok(Number.isFinite(rows[0].due));
  const definition = await run(["show", "loop-slack-1"], config, sent);
  assert.match(definition.out, /schedule: cron 0 13 \* \* \*/);
});

test("TC-LC9 --slug names the loop and the prompt is whatever sits at the id's directory", async () => {
  const config = makeConfig();
  seed(config, {});
  const sent = [];
  const missing = await run(["create", "--bot", "pi", "--cron", "*/30 * * * *", "--slug", "intake"], config, sent);
  assert.equal(missing.code, 3);
  assert.match(missing.out, /refused: prompt-file-missing/, "the directory is written before the loop");

  const file = promptFileFor(config, "intake-slack", "  \n");
  const empty = await run(["create", "--bot", "pi", "--cron", "*/30 * * * *", "--slug", "intake"], config, sent);
  assert.equal(empty.code, 3);
  assert.match(empty.out, /refused: empty-prompt/);

  writeFileSync(file, "check CI\n");
  const created = await run(["create", "--bot", "pi", "--cron", "*/30 * * * *", "--slug", "intake"], config, sent);
  assert.equal(created.code, 0);
  assert.equal(sent.at(-1).command.id, "intake-slack");

  const badSlug = await run(["create", "--bot", "pi", "--cron", "*/30 * * * *", "--slug", "In take"], config, sent);
  assert.equal(badSlug.code, 3);
  assert.match(badSlug.out, /refused: bad-slug/);
  assert.equal(sent.length, 1);
});

test("TC-LC11 the old prompt flags are refused on create and update, and a slug is required", async () => {
  const config = makeConfig();
  seed(config, { "watch-slack": loopOf({ id: "watch-slack" }) });
  const sent = [];
  const file = promptFileFor(config, "watch-slack");

  const noSlug = await run(["create", "--bot", "pi", "--cron", "*/30 * * * *"], config, sent);
  assert.equal(noSlug.code, 3);
  assert.match(noSlug.out, /refused: slug-required/);

  for (const extra of [["--prompt-file", file], ["--prompt", "check CI"], ["--prompt", "check CI", "--allow-inline"]]) {
    const created = await run(["create", "--bot", "pi", "--cron", "*/30 * * * *", "--slug", "watch", ...extra], config, sent);
    assert.equal(created.code, 3, extra.join(" "));
    assert.match(created.out, /refused: prompt-flag-removed/);
    const updated = await run(["update", "watch-slack", ...extra], config, sent);
    assert.equal(updated.code, 3, extra.join(" "));
    assert.match(updated.out, /refused: prompt-flag-removed/);
  }
  assert.equal(sent.length, 0);
});

test("TC-LC12 doctor reports shape drift without writing anything", async () => {
  const config = makeConfig();
  const canonical = promptFileFor(config, "intake-slack");
  promptFileFor(config, "loop-slack-3");
  seed(config, {
    "intake-slack": loopOf({ id: "intake-slack", prompt: "", promptFile: canonical }),
    "loop-slack-3": loopOf({ id: "loop-slack-3", prompt: "", promptFile: null }),
    "old-inline": loopOf({ id: "old-inline", prompt: "old rules", promptFile: null }),
    "gone-slack": loopOf({ id: "gone-slack", prompt: "" }),
    "moved-slack": loopOf({ id: "moved-slack", prompt: "", promptFile: join(config.configDir, "elsewhere", "prompt.md") }),
  });
  const sent = [];
  const report = await run(["doctor"], config, sent);
  assert.equal(sent.length, 0, "doctor never dispatches");
  assert.equal(report.code, 3, "a failing loop sets exit code 3");
  const lines = report.out.trim().split("\n");
  const byId = Object.fromEntries(lines.map((line) => { const [id, level, problems] = line.split("\t"); return [id, { level, problems }]; }));
  assert.deepEqual(byId["intake-slack"], { level: "ok", problems: "-" });
  assert.equal(byId["loop-slack-3"].level, "warn");
  assert.match(byId["loop-slack-3"].problems, /legacy-id/);
  assert.match(byId["old-inline"].problems, /inline-prompt/, "a loop that only carries inline text needs its file written");
  assert.equal(byId["old-inline"].level, "fail");
  assert.match(byId["gone-slack"].problems, /prompt-file-missing/);
  assert.match(byId["moved-slack"].problems, /prompt-file-missing/, "only the id's directory counts, wherever the old row pointed");
});

test("TC-LC10 show and list name the id's prompt file instead of pretending to carry the text", async () => {
  const config = makeConfig();
  const file = promptFileFor(config, "intake-slack");
  seed(config, { "intake-slack": loopOf({ id: "intake-slack", prompt: "", promptFile: "/elsewhere/prompt.md" }) });
  const sent = [];
  const shown = await run(["show", "intake-slack"], config, sent);
  assert.equal(shown.code, 0);
  assert.match(shown.out, new RegExp(`prompt-file: ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  const rows = formatLoopRows(listLoopRows(config, { loops: DAEMON.get(config) }));
  assert.equal(rows.length, 1);
  assert.match(rows[0], new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("TC-LC13 --title rides along on create and update, and an oversized one is refused", async () => {
  const config = makeConfig();
  seed(config, { "daily-briefing-slack": loopOf({ id: "daily-briefing-slack" }) });
  promptFileFor(config, "digest-slack");
  const sent = [];

  const created = await run(["create", "--bot", "pi", "--cron", "0 8 * * *", "--slug", "digest", "--title", "daily briefing"], config, sent);
  assert.equal(created.code, 0);
  assert.equal(sent.at(-1).command.title, "daily briefing");

  const renamed = await run(["update", "daily-briefing-slack", "--title", "morning brief"], config, sent);
  assert.equal(renamed.code, 0);
  assert.equal(sent.at(-1).command.title, "morning brief");

  const cleared = await run(["update", "daily-briefing-slack", "--title", ""], config, sent);
  assert.equal(cleared.code, 0);
  assert.equal(sent.at(-1).command.title, "", "an empty flag clears the title so the id takes over");

  const tooLong = await run(["update", "daily-briefing-slack", "--title", "x".repeat(81)], config, sent);
  assert.equal(tooLong.code, 3);
  assert.match(tooLong.out, /refused: title-too-long/);
  assert.equal(sent.at(-1).command.title, "", "a refused title is never dispatched");
});

test("TC-LC15 --bot moves a scheduled loop in place, and a bot the platform did not configure is refused", async () => {
  const config = makeConfig();
  config.bots = { pi: { name: "pi", botUser: "UPI" }, opencode: { name: "opencode", botUser: "UOC" } };
  seed(config, { "loop-slack-1": loopOf({ botId: "pi" }) });
  const sent = [];
  const moved = await run(["update", "loop-slack-1", "--bot", "opencode"], config, sent);
  assert.equal(moved.code, 0);
  assert.deepEqual(sent.at(-1).command, { op: "loop-update", id: "loop-slack-1", botId: "opencode" });

  const ghost = await run(["update", "loop-slack-1", "--bot", "ghost"], config, sent);
  assert.equal(ghost.code, 3);
  assert.match(ghost.out, /refused: unknown-bot/);
  const malformed = await run(["update", "loop-slack-1", "--bot", "Not A Bot"], config, sent);
  assert.equal(malformed.code, 3);
  assert.match(malformed.out, /refused: bad-bot/);
  assert.equal(sent.at(-1).command.botId, "opencode", "a refused switch dispatches nothing");

  promptFileFor(config, "digest-slack");
  const created = await run(["create", "--bot", "ghost", "--cron", "0 13 * * *", "--slug", "digest"], config, sent);
  assert.equal(created.code, 3);
  assert.match(created.out, /refused: unknown-bot/, "create refuses the same typo instead of parking the loop on the fallback worker");

  seed(config, { "loop-slack-1": loopOf({ botId: "ghost" }) });
  const [row] = doctorLoopRows(config, { loops: DAEMON.get(config) });
  assert.equal(row.level, "fail", "an unconfigured bot is a failure, not a warning");
  assert.ok(row.problems.includes("unknown-bot"), `doctor reports the bot the config no longer lists: ${row.problems}`);
});

test("TC-LC14 L in the day field is accepted, and the dialects around it stay refused", async () => {
  const config = makeConfig();
  seed(config, {});
  const sent = [];

  promptFileFor(config, "monthly-slack");
  const created = await run(["create", "--bot", "pi", "--cron", "0 21 L * *", "--slug", "monthly"], config, sent);
  assert.equal(created.code, 0);
  assert.equal(sent.at(-1).command.cron, "0 21 L * *");

  for (const expr of ["1,L * * * *", "L-3 * * * *", "LW * * * *", "0 9 * * 5L", "0 9 * * 1#2", "0 21 * * * *"]) {
    const bad = await run(["create", "--bot", "pi", "--cron", expr, "--slug", "monthly"], config, sent);
    assert.equal(bad.code, 3, expr);
    assert.match(bad.out, /refused: bad-cron/, expr);
  }

  seed(config, { "loop-slack-1": loopOf({ id: "loop-slack-1", cron: "0 21 L * *" }) });
  const rows = listLoopRows(config, { loops: DAEMON.get(config) });
  assert.equal(rows[0].schedule, "cron 0 21 L * *");
  assert.ok(Number.isFinite(rows[0].due));
});

test("TC-LC16 loop list prints the daemon's loops, and no daemon is pending — never the stale file", async () => {
  const config = makeConfig();
  seed(config, { "loop-slack-1": loopOf({ id: "loop-slack-1" }), "loop-slack-2": loopOf({ id: "loop-slack-2", state: "deleted" }) });
  const listed = await run(["list"], config);
  assert.equal(listed.code, 0);
  assert.match(listed.out, /^loop-slack-1\tarmed\t/);
  assert.doesNotMatch(listed.out, /loop-slack-2/);
  const all = await run(["list", "--all"], config);
  assert.equal(all.code, 3);
  assert.match(all.out, /refused: all-flag-removed/);

  const pending = await run(["list"], config, [], {}, { answer: async () => ({ delivered: false }) });
  assert.equal(pending.code, 1);
  assert.equal(pending.out, "pending\n", "the state file on disk is not a substitute for the daemon");

  const refused = await run(["list"], config, [], {}, { answer: async () => ({ delivered: true, result: { ok: false, refused: "failed" } }) });
  assert.equal(refused.code, 3);
  assert.match(refused.out, /refused: failed/);

  const threw = await run(["list"], config, [], {}, {
    answer: async () => {
      throw new Error("no daemon");
    },
  });
  assert.equal(threw.code, 1);
  assert.equal(threw.out, "pending\n");

  const malformed = await run(["list"], config, [], {}, { answer: async () => ({ delivered: true, result: { ok: true } }) });
  assert.equal(malformed.code, 1);
  assert.equal(malformed.out, "pending\n");
});

test("TC-LC17 a refused loop action is not printed as delivered", async () => {
  const config = makeConfig();
  seed(config, { "loop-slack-1": loopOf() });
  const { code, out } = await run(["run", "loop-slack-1"], config, [], {}, {
    answer: async (command) =>
      command.op === "loop-list"
        ? { delivered: true, result: { ok: true, loops: DAEMON.get(config) } }
        : { delivered: true, result: { ok: false, refused: "too-many-loops" } },
  });
  assert.equal(code, 3);
  assert.match(out, /refused: too-many-loops/);
  assert.doesNotMatch(out, /delivered/);
});

test("TC-LC18 the loop verbs that need an id refuse without one, and an unknown verb is refused", async () => {
  const config = makeConfig();
  seed(config, {});
  const missing = await run(["show"], config);
  assert.equal(missing.code, 3);
  assert.match(missing.out, /refused: missing-id/);
  const unknown = await run(["frobnicate"], config);
  assert.equal(unknown.code, 3);
  assert.match(unknown.out, /refused: unknown-verb/);
});

test("TC-LC19 update refuses a bad cron before dispatch", async () => {
  const config = makeConfig();
  seed(config, { "loop-slack-1": loopOf() });
  const sent = [];
  const badCron = await run(["update", "loop-slack-1", "--cron", "0 13 * *"], config, sent);
  assert.equal(badCron.code, 3);
  assert.match(badCron.out, /refused: bad-cron/);
  assert.equal(sent.length, 0);
});

test("TC-LC20 doctor flags a loop whose prompt file is empty", () => {
  const config = makeConfig();
  promptFileFor(config, "empty-slack", "\n");
  seed(config, { "empty-slack": loopOf({ id: "empty-slack", prompt: "", promptFile: null }) });
  const [row] = doctorLoopRows(config, { loops: DAEMON.get(config) });
  assert.equal(row.level, "fail");
  assert.ok(row.problems.includes("empty-prompt"));
});

test("TC-LC22 delete sends loop-delete and prints a busy refusal as refused", async () => {
  const config = makeConfig();
  seed(config, { "loop-slack-1": loopOf() });
  const busy = await run(["delete", "loop-slack-1"], config, [], {}, {
    answer: async (command) =>
      command.op === "loop-list"
        ? { delivered: true, result: { ok: true, loops: DAEMON.get(config) } }
        : { delivered: true, result: { ok: false, refused: "busy" } },
  });
  assert.equal(busy.code, 3);
  assert.match(busy.out, /refused: busy/);
});

test("TC-LC23 round prints the round row and history, including the agent session id", async () => {
  const config = makeConfig();
  mkdirSync(config.configDir, { recursive: true });
  const now = Date.parse("2026-11-06T00:00:00.000Z");
  const db = openStateDb(config.stateDb());
  db.query("INSERT INTO loops (id,cron,state,created_at) VALUES (?,?,?,?)").run("loop-slack-1", "*/30 * * * *", "armed", now);
  db.query("INSERT INTO threads (thread_ts,channel,origin,last_msg_at,created_at) VALUES (?,?,?,?,?)").run("111.222", "C0LOOP", "loop_result", now, now);
  const threadId = db.query("SELECT id FROM threads WHERE thread_ts = ?").get("111.222").id;
  const jobId = Number(
    db
      .query("INSERT INTO jobs (kind,status,created_at,updated_at,dedupe_id,text,root_text,bot_id,channel,thread,message_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run("loop", "done", now, now + 1, "loop-slack-1-r1", "prompt", "prompt", "pi", "C0LOOP", "111.222", "m1").lastInsertRowid,
  );
  db.query("INSERT INTO loop_rounds (id,job_id,loop_id,round,agent_session_id,thread_id,started_at) VALUES (?,?,?,?,?,?,?)")
    .run(1993, jobId, "loop-slack-1", 1, "ses-round-1", threadId, now);
  db.close();
  appendRound(config.loopHistoryDir, "loop-slack-1", {
    runId: "loop-slack-1-r1",
    loopId: "loop-slack-1",
    round: 1,
    roundId: 1993,
    agentSessionId: "ses-round-1",
    at: "2026-11-06T00:05:00.000Z",
    trigger: "tick",
    jobId: `job-${jobId}`,
    bot: "pi",
    messageId: "m1",
    outcome: "ok",
    output: "first round",
  });
  const shown = await run(["round", "loop-slack-1-r1"], config);
  assert.equal(shown.code, 0);
  assert.match(shown.out, /^runId: loop-slack-1-r1$/m);
  assert.match(shown.out, /^roundId: 1993$/m);
  assert.match(shown.out, new RegExp(`^jobId: job-${jobId}$`, "m"));
  assert.match(shown.out, /^bot: pi$/m);
  assert.match(shown.out, /^trigger: tick$/m);
  assert.match(shown.out, /^status: done$/m);
  assert.match(shown.out, /^outcome: ok$/m);
  assert.match(shown.out, /^agentSessionId: ses-round-1$/m);
  assert.match(shown.out, /^channel: C0LOOP$/m);
  assert.match(shown.out, /^threadTs: 111\.222$/m);
  assert.match(shown.out, /^messageId: m1$/m);
  const missing = await run(["round"], config);
  assert.equal(missing.code, 3);
  assert.match(missing.out, /refused: missing-id/);
  const bad = await run(["round", "not-a-run"], config);
  assert.equal(bad.code, 3);
  assert.match(bad.out, /refused: bad-run-id/);
  const unknown = await run(["round", "loop-slack-1-r9"], config);
  assert.equal(unknown.code, 3);
  assert.match(unknown.out, /refused: not-found/);
  const noDbConfig = makeConfig({ stateDb: () => join(config.configDir, "missing.db") });
  const noDb = await run(["round", "loop-slack-1-r9"], noDbConfig);
  assert.equal(noDb.code, 3);
  assert.match(noDb.out, /refused: no-state-db/);
});
