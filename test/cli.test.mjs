import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { JOB_ACTIONS, dueFrom, durationMs, emitNotice, jobCancelName, listJobs, main, parseNoticeId, precheckSchedule, readNotice, readNoticeText, sendCommand, unknownNoticeFlag } from "../src/cli.mjs";
import { parseFamily } from "../src/command.mjs";
import { readEnvFile } from "../src/config.mjs";
import { openStateDb } from "../src/state/db.mjs";
import { configureTimeZone } from "../src/shared/time.mjs";

test("readEnv parses KEY=value lines and ignores comments", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-env-"));
  const file = join(dir, "slack-app.env");
  writeFileSync(file, "# comment\nSLACK_APP_TOKEN=xapp-1\nSLACK_BOT_TOKEN=spaced \ninvalid line\n FOO=  indented\nBAR=\n");
  assert.deepEqual(readEnvFile(file), { SLACK_APP_TOKEN: "xapp-1", SLACK_BOT_TOKEN: "spaced", BAR: "" });
});

test("readEnv returns an empty object for a missing file", () => {
  assert.deepEqual(readEnvFile("/nonexistent/slack-app.env"), {});
});

test("the job verbs are list, cancel, restart and redeliver", () => {
  assert.deepEqual([...JOB_ACTIONS].sort(), ["cancel", "list", "redeliver", "restart"]);
  assert.equal(JOB_ACTIONS.has("start"), false);
});

test("the declared surface splits flags from positional words", () => {
  assert.deepEqual(parseFamily("job", ["list", "--key=th-1"]), {
    verb: "list",
    positional: [],
    flags: { key: "th-1" },
  });
  // A flag the command does not declare is an error, not a positional that swallows
  // the word after it.
  assert.equal(parseFamily("job", ["list", "--all", "intake"]), null);
});

test("TC-J1 schedule cancel reads the name from the positional word, never the verb", () => {
  const { flags, positional } = parseFamily("schedule", ["cancel", "abc-123"]);
  assert.equal(jobCancelName(flags, positional), "abc-123");
});

test("TC-J2 schedule cancel prefers --name when both forms are given", () => {
  const { flags, positional } = parseFamily("schedule", ["cancel", "--name", "xyz", "abc"]);
  assert.equal(jobCancelName(flags, positional), "xyz");
});

test("TC-J3 schedule cancel has no target when the name is missing", () => {
  const { flags, positional } = parseFamily("schedule", ["cancel"]);
  assert.equal(jobCancelName(flags, positional), "");
});

test("TC-J4 schedule keeps its flags out of the positional words", () => {
  const { verb, flags, positional } = parseFamily("schedule", ["create", "--name", "n1", "--in", "30m"]);
  assert.equal(verb, "create");
  assert.equal(flags.name, "n1");
  assert.equal(flags.in, "30m");
  assert.deepEqual(positional, []);
});

test("sendCommand reports delivered only after the daemon wrote a result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-cmd-"));
  const config = { commandDir: () => join(dir, "slack") };
  const answer = () => {
    for (const name of readdirSync(join(dir, "slack"))) {
      if (name.endsWith(".json")) writeFileSync(join(dir, "slack", `${name}.result`), JSON.stringify({ ok: true }));
    }
  };
  const delivered = await sendCommand(config, { op: "cancel-job", job: "job-1" }, { sleep: async () => answer(), waitMs: 1_000 });
  assert.equal(delivered.delivered, true);
  assert.equal(delivered.result.ok, true);
  const refused = await sendCommand(config, { op: "cancel-job", job: "job-2" }, { sleep: async () => {
    for (const name of readdirSync(join(dir, "slack"))) {
      if (name.endsWith(".json")) writeFileSync(join(dir, "slack", `${name}.result`), JSON.stringify({ ok: false, refused: "not-running" }));
    }
  }, waitMs: 1_000 });
  assert.equal(refused.result.refused, "not-running");
  const quiet = { commandDir: () => join(dir, "quiet") };
  const pending = await sendCommand(quiet, { op: "cancel-job", job: "job-3" }, { waitMs: 0 });
  assert.equal(pending.delivered, false);
});

test("the command directory is private so other users cannot inject commands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-cmd-mode-"));
  const config = { commandDir: () => join(dir, "slack") };
  await sendCommand(config, { op: "action" }, { waitMs: 0 });
  assert.equal(statSync(join(dir, "slack")).mode & 0o777, 0o700);
});

test("TC-NT11 --text reads @file and stdin, trims both", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-text-"));
  const file = join(dir, "body.md");
  writeFileSync(file, "  文件里的正文  \n");
  assert.deepEqual(await readNoticeText(`@${file}`), { text: "文件里的正文" });
  assert.deepEqual(await readNoticeText("  行内  "), { text: "行内" });
  assert.deepEqual(await readNoticeText("@"), { error: "text-required" });
  assert.deepEqual(await readNoticeText("@/nonexistent/body.md"), { error: "text-file-unreadable" });
  const stdin = Readable.from(["第一行\n", "第二行\n"]);
  assert.deepEqual(await readNoticeText("-", { stdin }), { text: "第一行\n第二行" });
  assert.deepEqual(await readNoticeText(undefined), { text: "" });
});

test("TC-NT12 notice emit accepts text, title, channel and thread only", () => {
  assert.equal(unknownNoticeFlag({ text: "hi", title: "t", channel: "hours", thread: "1.0" }), null);
  for (const flag of ["platform", "code", "to", "text-file", "prompt", "prompt-file", "reply-mode", "reply-key"]) {
    assert.equal(unknownNoticeFlag({ text: "hi", [flag]: "x" }), flag, `${flag} is no longer a notice flag`);
  }
});

test("TC-SJ15 durations and due times parse into absolute stamps", () => {
  const nowMs = Date.parse("2026-11-05T20:00:00+08:00");
  assert.equal(durationMs("30m", 0), 1_800_000);
  assert.equal(durationMs("2h", 0), 7_200_000);
  assert.equal(durationMs("45s", 0), 45_000);
  assert.equal(durationMs("1d", 0), 86_400_000);
  assert.equal(durationMs("nonsense", 42), 42);
  assert.equal(durationMs(undefined, 42), 42);
  assert.equal(dueFrom({}, nowMs), null);
  assert.equal(dueFrom({ in: "30m" }, nowMs), new Date(nowMs + 1_800_000).toISOString());
  assert.equal(dueFrom({ at: "2026-11-06T03:00:00+08:00" }, nowMs), new Date("2026-11-06T03:00:00+08:00").toISOString());
  assert.equal(dueFrom({ at: "not-a-date" }, nowMs), null);
  assert.equal(dueFrom({ in: "soon" }, nowMs), null);
});

test("TC-SJ16 the local precheck refuses a bad schedule before writing any command", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-precheck-"));
  const file = join(dir, "relay-fake.json");
  writeFileSync(file, JSON.stringify({ convs: { "th-1": { session: "fs-th-1" } }, seen: { "dup-1": "job-3" }, jobs: {} }));
  assert.equal(precheckSchedule(file, { key: "th-1", name: "new", prompt: "看一下" }), null);
  assert.equal(precheckSchedule(file, { key: "th-1", name: "Bad Name", prompt: "看一下" }), "name-invalid");
  assert.equal(precheckSchedule(file, { key: "th-2", name: "new", prompt: "看一下" }), "unknown-key");
  assert.equal(precheckSchedule(file, { key: "th-1", name: "dup-1", prompt: "看一下" }), "name-taken");
  assert.equal(precheckSchedule(file, { key: "th-1", name: "new", prompt: "  " }), "empty-prompt");
  assert.equal(precheckSchedule(file, { key: "th-1", name: "new", prompt: "x".repeat(8 * 1024 + 1) }), "too-long");
  assert.equal(precheckSchedule(join(dir, "missing.json"), { key: "th-1", name: "new", prompt: "看一下" }), "no-state");
  assert.deepEqual(readdirSync(dir), ["relay-fake.json"]);
});

test("TC-SJ17 job list prints the dedupe id, the due time and the brief head", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-list-"));
  const file = join(dir, "relay-fake.json");
  writeFileSync(
    file,
    JSON.stringify({
      convs: {},
      seen: {},
      jobs: {
        "job-1": { id: "job-1", key: "th-1", status: "scheduled", dueAt: "2026-11-05T21:00:00+08:00", inbound: { dedupeId: "d-later", text: "看进度\n第二行" } },
        "job-2": { id: "job-2", key: "th-1", status: "done", inbound: { dedupeId: "d-done", text: "旧的一轮" } },
        "job-3": { id: "job-3", key: "th-2", status: "running", dueAt: null, inbound: { dedupeId: "d-now", text: "本轮" } },
      },
    }),
  );
  const lines = listJobs(file, "th-1");
  assert.deepEqual(lines, ["scheduled\tjob-1\tth-1\t-\t2026-11-05T21:00:00+08:00\t看进度"]);
  assert.equal(listJobs(file, null).length, 2);
  assert.deepEqual(listJobs(join(dir, "missing.json"), null), []);
});

test("TC-ST21 stall is gone and points at job cancel/restart", async () => {
  const out = [];
  const err = [];
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  const previous = process.exitCode;
  process.stdout.write = (chunk) => (out.push(String(chunk)), true);
  process.stderr.write = (chunk) => (err.push(String(chunk)), true);
  process.exitCode = 0;
  try {
    await main(["stall", "help"]);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const text = [...out, ...err].join("");
  const exit = process.exitCode ?? 0;
  process.exitCode = previous;
  assert.equal(exit, 3);
  assert.match(text, /job cancel/);
  assert.match(text, /job restart/);
  assert.doesNotMatch(text, /stall <platform>/);
});

test("TC-NT10 notice emit builds --code and --title into the head", async () => {
  configureTimeZone("Asia/Shanghai");
  const dir = mkdtempSync(join(tmpdir(), "relay-notice-emit-"));
  const config = { commandDir: () => join(dir, "slack") };
  const written = [];
  const seen = new Set();
  const timer = setInterval(() => {
    let names = [];
    try {
      names = readdirSync(join(dir, "slack"));
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json") || seen.has(name)) continue;
      const file = join(dir, "slack", name);
      seen.add(name);
      written.push(JSON.parse(readFileSync(file, "utf8")));
      writeFileSync(`${file}.result`, JSON.stringify({ ok: true }));
    }
  }, 5);
  try {
    const at = Date.parse("2026-12-04T01:00:00Z");
    const sent = await emitNotice(config, "累计 8h20m", { title: "工时", group: "system", at, log: () => {} });
    assert.equal(sent.delivered, true);
    const coded = await emitNotice(config, "", { group: "system", code: "N2001", at, log: () => {} });
    assert.equal(coded.delivered, true);
  } finally {
    clearInterval(timer);
  }
  assert.equal(written.length, 2);
  assert.equal(written[0].head, "N9000:2026-12-04T09:00:00+08:00 工时");
  assert.equal(written[0].text, "累计 8h20m");
  assert.equal(written[0].at, "2026-12-04T01:00:00.000Z");
  assert.equal(written[0].channel, null);
  assert.equal(written[0].thread, null);
  assert.equal(written[1].head, "N2001:2026-12-04T09:00:00+08:00 loop 已暂停");
  assert.equal(written[1].text, "");
});

test("TC-NT13 notice emit resolves the conversation, the thread cache, a group, a channel id — and refuses an unknown thread", async () => {
  configureTimeZone("Asia/Shanghai");
  const root = mkdtempSync(join(tmpdir(), "relay-notice-cli-"));
  const configDir = join(root, ".config/agent-relay");
  mkdirSync(join(configDir, "threads"), { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({ slack: { defaultGroup: "system", groups: { system: "CCHANSYS", hours: "CCHANHOURS" } } }),
  );
  writeFileSync(
    join(configDir, "relay-slack.json"),
    JSON.stringify({ convs: { "slack-1796189699000001-pi": { channel: "CCHANCONV" } } }),
  );
  writeFileSync(
    join(configDir, "threads", "CCHANCACHE__1796000000.000002.json"),
    JSON.stringify({ channel: "CCHANCACHE", thread: "1796000000.000002" }),
  );
  const cmdDir = join(configDir, "relay-slack.cmd");
  const written = [];
  const seen = new Set();
  const timer = setInterval(() => {
    let names = [];
    try {
      names = readdirSync(cmdDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json") || seen.has(name)) continue;
      const file = join(cmdDir, name);
      seen.add(name);
      written.push(JSON.parse(readFileSync(file, "utf8")));
      writeFileSync(`${file}.result`, JSON.stringify({ ok: true }));
    }
  }, 5);
  const saved = { configDir: process.env.AGENT_RELAY_CONFIG_DIR, home: process.env.HOME };
  const savedExit = process.exitCode;
  const out = [];
  const err = [];
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.env.AGENT_RELAY_CONFIG_DIR = configDir;
  process.env.HOME = root;
  process.stdout.write = (chunk) => (out.push(String(chunk)), true);
  process.stderr.write = (chunk) => (err.push(String(chunk)), true);
  try {
    process.exitCode = 0;
    await main(["notice", "emit", "--text", "conv 里的", "--thread", "1796189699.000001"]);
    assert.equal(written[0].channel, "CCHANCONV", "state.convs names the thread's channel");
    assert.equal(written[0].thread, "1796189699.000001");
    assert.equal(process.exitCode, 0);

    process.exitCode = 0;
    await main(["notice", "emit", "--text", "缓存里的", "--thread", "1796000000.000002"]);
    assert.equal(written[1].channel, "CCHANCACHE", "the threads cache names the channel when state.convs does not");

    process.exitCode = 0;
    await main(["notice", "emit", "--text", "整点", "--channel", "hours"]);
    assert.equal(written[2].group, "hours", "a configured group name stays a group");
    assert.equal(written[2].channel, null);

    process.exitCode = 0;
    await main(["notice", "emit", "--text", "直接", "--channel", "CCHANMAIN"]);
    assert.equal(written[3].channel, "CCHANMAIN", "a channel id goes there directly");

    process.exitCode = 0;
    await main(["notice", "emit", "--text", "没处去", "--thread", "111.000001"]);
    assert.equal(process.exitCode, 3, "an unknown thread is an error, not a reroute");
    assert.match(err.join(""), /refused: thread-unresolved/);
    assert.equal(written.length, 4, "nothing was posted");

    process.exitCode = 0;
    await main(["notice", "emit", "--text", "old", "--platform", "slack"]);
    assert.equal(process.exitCode, 3);
    assert.match(err.join(""), /unknown option '--platform'/);
    assert.equal(written.length, 4);

    process.exitCode = 0;
    await main(["notice", "emit", "--text", "unknown group", "--channel", "nope"]);
    assert.equal(process.exitCode, 3);
    assert.match(err.join(""), /refused: bad-channel/);
    assert.equal(written.length, 4);
  } finally {
    clearInterval(timer);
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    process.exitCode = savedExit;
    if (saved.configDir === undefined) delete process.env.AGENT_RELAY_CONFIG_DIR;
    else process.env.AGENT_RELAY_CONFIG_DIR = saved.configDir;
    if (saved.home === undefined) delete process.env.HOME;
    else process.env.HOME = saved.home;
  }
});

test("TC-NT18 notice get reads SQLite by integer id; ntc- is alias only", () => {
  assert.equal(parseNoticeId("4"), 4);
  assert.equal(parseNoticeId("ntc-4"), 4);
  assert.equal(parseNoticeId(""), null);
  const dir = mkdtempSync(join(tmpdir(), "relay-notice-get-"));
  const dbFile = join(dir, "relay-slack.db");
  const jsonFile = join(dir, "relay-slack.json");
  writeFileSync(jsonFile, JSON.stringify({ notices: {} }));
  const db = openStateDb(dbFile);
  db.query("INSERT INTO notices (id, message_id, sent_at, text, prompt) VALUES (?,?,?,?,?)")
    .run(42, "m-42", Date.now(), "正文来自库", "附加 prompt");
  db.close();
  const fromDb = readNotice(jsonFile, "42", dbFile);
  assert.equal(fromDb?.text, "正文来自库");
  assert.equal(fromDb?.prompt, "附加 prompt");
  assert.equal(fromDb?.id, "42");
  assert.equal(readNotice(jsonFile, "ntc-42", dbFile)?.text, "正文来自库");
  assert.equal(readNotice(jsonFile, "99", dbFile), null);
});
