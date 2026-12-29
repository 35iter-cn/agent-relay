import test from "node:test";
import { setLog } from "../src/application/shared/log.ts";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import {
  DEFAULT_GRACE_MS,
  dueFrom,
  jobCancelName,
  readNoticeText,
  reportSent,
  sendCommand,
} from "../src/adapters/cli/plumbing.ts";
import { durationMs } from "../src/domain/shared/duration.ts";
import { localDay } from "../src/domain/shared/time.ts";
import {
  emitNotice,
  notice,
  parseNoticeId,
  readNotice,
  unknownNoticeFlag,
} from "../src/adapters/cli/commands/notices.ts";
import { JOB_ACTIONS, job, schedule } from "../src/adapters/cli/commands/jobs.ts";
import { LOOP_ACTIONS, loop } from "../src/adapters/cli/commands/loops.ts";
import { restart } from "../src/adapters/cli/commands/restart.ts";
import { soul } from "../src/adapters/cli/commands/souls.ts";
import { conversation } from "../src/adapters/cli/commands/conversations.ts";
import {
  downCommand,
  service,
  statusCommand,
  upCommand,
} from "../src/adapters/cli/commands/service.ts";
import { serve } from "../src/serve.ts";
import { ServeCommand } from "../src/adapters/cli/commands/serve.ts";
import { Cli, COMMANDS } from "../src/adapters/cli/index.ts";
import { main } from "../src/main.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";
import { selfCommand } from "../src/adapters/shared/self.ts";
import { configureTimeZone } from "../src/domain/shared/time.ts";
import { ConfigError } from "../src/application/contracts/config.ts";
import { makeCliIo } from "./fixtures/cli-io.ts";

test("the job verbs are list, cancel, restart and redeliver", () => {
  assert.deepEqual([...JOB_ACTIONS].sort(), ["cancel", "list", "redeliver", "restart"]);
  assert.equal(JOB_ACTIONS.has("start"), false);
});

test("the declared surface splits flags from positional words", () => {
  assert.deepEqual(job.parse(["list", "--key=th-1"]), {
    verb: "list",
    positional: [],
    flags: { key: "th-1" },
  });
  // A flag the command does not declare is an error, not a positional that swallows
  // the word after it.
  const cli = makeCliIo();
  assert.equal(job.parse(["list", "--all", "intake"], { io: cli.io }), null);
  assert.equal(cli.code(), 3);
});

test("TC-J1 schedule cancel reads the name from the positional word, never the verb", () => {
  const { flags, positional } = schedule.parse(["cancel", "abc-123"]);
  assert.equal(jobCancelName(flags, positional), "abc-123");
});

test("TC-J2 schedule cancel prefers --name when both forms are given", () => {
  const { flags, positional } = schedule.parse(["cancel", "--name", "xyz", "abc"]);
  assert.equal(jobCancelName(flags, positional), "xyz");
});

test("TC-J3 schedule cancel has no target when the name is missing", () => {
  const { flags, positional } = schedule.parse(["cancel"]);
  assert.equal(jobCancelName(flags, positional), "");
});

test("TC-J4 schedule keeps its flags out of the positional words", () => {
  const { verb, flags, positional } = schedule.parse(["create", "--name", "n1", "--in", "30m"]);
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
      if (name.endsWith(".json"))
        writeFileSync(join(dir, "slack", `${name}.result`), JSON.stringify({ ok: true }));
    }
  };
  const delivered = await sendCommand(
    config,
    { op: "cancel-job", job: "job-1" },
    { sleep: async () => answer(), waitMs: 1_000 },
  );
  assert.equal(delivered.delivered, true);
  assert.equal(delivered.result.ok, true);
  const refused = await sendCommand(
    config,
    { op: "cancel-job", job: "job-2" },
    {
      sleep: async () => {
        for (const name of readdirSync(join(dir, "slack"))) {
          if (name.endsWith(".json"))
            writeFileSync(
              join(dir, "slack", `${name}.result`),
              JSON.stringify({ ok: false, refused: "not-running" }),
            );
        }
      },
      waitMs: 1_000,
    },
  );
  assert.equal(refused.result.refused, "not-running");
  const quiet = { commandDir: () => join(dir, "quiet") };
  const pending = await sendCommand(quiet, { op: "cancel-job", job: "job-3" }, { waitMs: 0 });
  assert.equal(pending.delivered, false);
});

test("the command directory is private so other users cannot inject commands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-cmd-mode-"));
  const config = { commandDir: () => join(dir, "slack") };
  await sendCommand(config, { op: "action" }, { waitMs: 0 });
  if (process.platform !== "win32") assert.equal(statSync(join(dir, "slack")).mode & 0o777, 0o700);
});

test("TC-NT11 --text reads @file and stdin, trims both", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-text-"));
  const file = join(dir, "body.md");
  writeFileSync(file, "  body from the file  \n");
  assert.deepEqual(await readNoticeText(`@${file}`), { text: "body from the file" });
  assert.deepEqual(await readNoticeText("  inline  "), { text: "inline" });
  assert.deepEqual(await readNoticeText("@"), { error: "text-required" });
  assert.deepEqual(await readNoticeText("@/nonexistent/body.md"), {
    error: "text-file-unreadable",
  });
  const stdin = Readable.from(["first line\n", "second line\n"]);
  assert.deepEqual(await readNoticeText("-", { stdin }), { text: "first line\nsecond line" });
  assert.deepEqual(await readNoticeText(undefined), { text: "" });
});

test("TC-NT12 notice emit accepts text, title, channel and thread only", () => {
  assert.equal(
    unknownNoticeFlag({ text: "hi", title: "t", channel: "hours", thread: "1.0" }),
    null,
  );
  for (const flag of [
    "platform",
    "code",
    "to",
    "text-file",
    "prompt",
    "prompt-file",
    "reply-mode",
    "reply-key",
  ]) {
    assert.equal(
      unknownNoticeFlag({ text: "hi", [flag]: "x" }),
      flag,
      `${flag} is no longer a notice flag`,
    );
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
  assert.equal(
    dueFrom({ at: "2026-11-06T03:00:00+08:00" }, nowMs),
    new Date("2026-11-06T03:00:00+08:00").toISOString(),
  );
  assert.equal(dueFrom({ at: "not-a-date" }, nowMs), null);
  assert.equal(dueFrom({ in: "soon" }, nowMs), null);
});

test("TC-ST21 stall is gone and points at job cancel/restart", async () => {
  const cli = makeCliIo();
  // main() reads the ambient home; keep it off the machine's real state db.
  const box = mkdtempSync(join(tmpdir(), "relay-cli-home-"));
  const savedHome = process.env.HOME;
  process.env.HOME = box;
  try {
    await main(["stall", "help"], cli.io);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
  const text = [...cli.out, ...cli.err].join("");
  assert.equal(cli.code(), 3);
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
    const sent = await emitNotice(config, "total 8h20m", {
      title: "worklog",
      group: "system",
      at,
    });
    assert.equal(sent.delivered, true);
    const coded = await emitNotice(config, "", {
      group: "system",
      code: "N2001",
      at,
    });
    assert.equal(coded.delivered, true);
  } finally {
    clearInterval(timer);
  }
  assert.equal(written.length, 2);
  assert.equal(written[0].head, "N9000:2026-12-04T09:00:00+08:00 worklog");
  assert.equal(written[0].text, "total 8h20m");
  assert.equal(written[0].at, "2026-12-04T01:00:00.000Z");
  assert.equal(written[0].channel, null);
  assert.equal(written[0].thread, null);
  assert.equal(written[1].head, "N2001:2026-12-04T09:00:00+08:00 Loop paused");
  assert.equal(written[1].text, "");
});

test("TC-NT18 notice get reads SQLite by integer id; ntc- is an alias, and the db is reported when it is gone", () => {
  assert.equal(parseNoticeId("4"), 4);
  assert.equal(parseNoticeId("ntc-4"), 4);
  assert.equal(parseNoticeId(""), null);
  const dir = mkdtempSync(join(tmpdir(), "relay-notice-get-"));
  const dbFile = join(dir, "relay-slack.db");
  const db = openStateDb(dbFile);
  db.query("INSERT INTO notices (id, message_id, sent_at, text, prompt) VALUES (?,?,?,?,?)").run(
    42,
    "m-42",
    Date.now(),
    "body from the DB",
    "extra prompt",
  );
  db.query("INSERT INTO notices (id, message_id, sent_at, text, prompt) VALUES (?,?,?,?,?)").run(
    43,
    "m-43",
    Date.now(),
    "body only",
    null,
  );
  db.close();
  const fromDb = readNotice(dbFile, "42");
  assert.equal(fromDb.notice?.text, "body from the DB");
  assert.equal(fromDb.notice?.prompt, "extra prompt");
  assert.equal(fromDb.notice?.id, "42");
  assert.equal(readNotice(dbFile, "ntc-42").notice?.text, "body from the DB");
  assert.deepEqual(readNotice(dbFile, "43").notice, { id: "43", text: "body only", prompt: "" });
  assert.equal(readNotice(dbFile, "99").notice, null, "an id with no stored body is not an answer");
  assert.equal(readNotice(dbFile, "nope").error, "notice-id-invalid");
  assert.equal(readNotice(join(dir, "missing.db"), "42").error, "no-state-db");
  assert.equal(readNotice(null, "42").error, "no-state-db");
  writeFileSync(join(dir, "garbage.db"), "not a database");
  assert.equal(readNotice(join(dir, "garbage.db"), "42").error, "state-db-unreadable");
});

function makeConfig(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-cli-cmd-"));
  const configDir = join(dir, ".config/agent-relay");
  mkdirSync(configDir, { recursive: true });
  return {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    loopHistoryDir: join(configDir, "loops"),
    userPromptsDir: join(configDir, "prompts"),
    stateDb: () => join(configDir, "relay-slack.db"),
    commandDir: () => join(configDir, "relay-fake.cmd"),
    bots: { pi: { name: "pi", botToken: "x", botUser: "UPI", agent: "pi" } },
    groups: [{ name: "system", channel: "C0SYSTEM" }],
    ...overrides,
  };
}

/** Run one command handler with stdout/stderr captured and the exit code read back. */
async function invoke(cmd, argv, config, deps = {}) {
  const cli = makeCliIo();
  await cmd.handle(argv, config, { ...deps, io: cli.io });
  return { code: cli.code(), out: cli.out.join(""), err: cli.err.join("") };
}

// ── job: the seam between the CLI and the daemon's answer ──────────────────────────

test("TC-JB1 job list prints the rows the daemon returned and asks for the requested key", async () => {
  const config = makeConfig();
  const seen = [];
  const { code, out } = await invoke(job, ["list", "--key", "th-1"], config, {
    sendCommand: async (cfg, command) => (
      seen.push(command),
      {
        delivered: true,
        result: { ok: true, rows: ["running\tjob-8067\tth-1\tdemo\t-\tcheck CI"] },
      }
    ),
  });
  assert.deepEqual(seen, [{ op: "list-jobs", key: "th-1" }]);
  assert.equal(code, 0);
  assert.equal(out, "running\tjob-8067\tth-1\tdemo\t-\tcheck CI\n");
});

test("TC-JB2 a daemon that does not answer is pending, not an empty list", async () => {
  const config = makeConfig();
  const { code, out, err } = await invoke(job, ["list"], config, {
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(code, 1);
  assert.equal(out, "pending\n", "'no jobs' and 'no daemon' must not look the same");
  assert.equal(err, "");
});

test("TC-JB3 a refused or malformed list is refused, not printed as an empty list", async () => {
  const config = makeConfig();
  const refused = await invoke(job, ["list"], config, {
    sendCommand: async () => ({ delivered: true, result: { ok: false, refused: "failed" } }),
  });
  assert.equal(refused.code, 3);
  assert.equal(refused.out, "");
  assert.match(refused.err, /^refused: failed$/m);

  const malformed = await invoke(job, ["list"], config, {
    sendCommand: async () => ({ delivered: true, result: { ok: true, rows: "not-an-array" } }),
  });
  assert.equal(malformed.code, 3);
  assert.match(malformed.err, /^refused: bad-result$/m);
});

test("TC-JB4 cancelling a round that already ended is the daemon's refusal, never 'cancelled'", async () => {
  const config = makeConfig();
  const { code, out, err } = await invoke(job, ["cancel", "job-8067"], config, {
    sendCommand: async () => ({
      delivered: true,
      result: { ok: false, refused: "nothing-to-cancel" },
    }),
  });
  assert.equal(code, 3);
  assert.equal(out, "", "the broken CLI printed 'cancelled' here");
  assert.match(err, /^refused: nothing-to-cancel$/m);
});

test("TC-JB5 restarting a finished round is refused with the daemon's word", async () => {
  const config = makeConfig();
  const seen = [];
  const { code, err } = await invoke(job, ["restart", "job-9", "change the command"], config, {
    sendCommand: async (cfg, command) => (
      seen.push(command),
      { delivered: true, result: { ok: false, refused: "not-running" } }
    ),
  });
  assert.deepEqual(seen, [{ op: "restart-job", job: "job-9", text: "change the command" }]);
  assert.equal(code, 3);
  assert.match(err, /^refused: not-running$/m);
});

test("TC-JB6 an ok:false result with no refused word is still a refusal", () => {
  const cli = makeCliIo();
  const reported = reportSent({ delivered: true, result: { ok: false } }, "cancelled", cli.io);
  assert.equal(reported, false);
  assert.equal(cli.code(), 3);
  assert.deepEqual(cli.out, []);
  assert.deepEqual(cli.err, ["refused: failed\n"]);
});

test("TC-JB7 job cancel and restart need an id, and an unknown verb is refused", async () => {
  const config = makeConfig();
  const missing = await invoke(job, ["cancel"], config, {
    sendCommand: async () => {
      throw new Error("dispatched");
    },
  });
  assert.equal(missing.code, 3);
  assert.match(missing.err, /^refused: missing-id$/m);
  const unknown = await invoke(job, ["frobnicate"], config, {
    sendCommand: async () => {
      throw new Error("dispatched");
    },
  });
  assert.equal(unknown.code, 3);
  assert.match(unknown.err, /^refused: unknown-verb$/m);
});

// ── schedule: the target is this turn, the body is stdin, the daemon validates ──────

test("TC-SJ22 schedule list prints the daemon's scheduled rows and asks for scheduled only", async () => {
  const config = makeConfig();
  const seen = [];
  const { code, out } = await invoke(schedule, ["list"], config, {
    env: { AGENT_RELAY_PLATFORM: "slack" },
    sendCommand: async (cfg, command) => (
      seen.push(command),
      {
        delivered: true,
        result: {
          ok: true,
          rows: [
            "scheduled\tjob-1\tth-1\tn1\t2026-12-11T09:00:00.000Z\t/prompts/jobs/n1/prompt.md",
          ],
        },
      }
    ),
  });
  assert.deepEqual(seen, [{ op: "list-jobs", scheduledOnly: true }]);
  assert.equal(code, 0);
  assert.match(out, /^scheduled\tjob-1\tth-1\tn1\t/);
});

test("TC-SJ23 schedule is refused outside the daemon's own platform and on a daemon that cannot answer", async () => {
  const config = makeConfig();
  const wrong = await invoke(schedule, ["list"], config, {
    env: {},
    sendCommand: async () => {
      throw new Error("dispatched");
    },
  });
  assert.equal(wrong.code, 3);
  assert.match(wrong.err, /^refused: bad-platform$/m);
  const offline = await invoke(schedule, ["list"], config, {
    env: { AGENT_RELAY_PLATFORM: "slack" },
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(offline.code, 1);
  assert.equal(offline.out, "pending\n");
});

test("TC-SJ24 schedule create sends this turn's row id, the name, the body and the due time", async () => {
  const config = makeConfig();
  const seen = [];
  const { code, out } = await invoke(
    schedule,
    ["create", "--name", "nightly", "--in", "30m"],
    config,
    {
      env: { AGENT_RELAY_PLATFORM: "slack", AGENT_RELAY_CONVERSATION_ID: "12" },
      isTTY: false,
      stdin: Readable.from(["check CI\n"]),
      sendCommand: async (cfg, command) => (
        seen.push(command),
        { delivered: true, result: { ok: true, job: "job-77" } }
      ),
    },
  );
  assert.equal(code, 0);
  assert.equal(seen.length, 1);
  const command = seen[0];
  assert.equal(command.op, "schedule");
  assert.equal(command.conversationId, 12);
  assert.equal(command.targetRoundId, null);
  assert.equal(command.name, "nightly");
  assert.equal(command.prompt, "check CI");
  assert.equal(command.join, false);
  assert.equal(command.graceMs, DEFAULT_GRACE_MS);
  assert.ok(Number.isFinite(Date.parse(command.dueAt)));
  assert.equal(out, `scheduled\t${join(config.userPromptsDir, "jobs", "nightly", "prompt.md")}\n`);

  const inRound = await invoke(schedule, ["create", "--name", "n2"], config, {
    env: { AGENT_RELAY_PLATFORM: "slack", AGENT_RELAY_LOOP_ROUND_ID: "34" },
    isTTY: false,
    stdin: Readable.from(["body"]),
    sendCommand: async (cfg, command) => (
      seen.push(command),
      { delivered: true, result: { ok: true } }
    ),
  });
  assert.equal(inRound.code, 0);
  assert.equal(seen.at(-1).targetRoundId, 34);
  assert.equal(seen.at(-1).conversationId, null);
});

test("TC-SJ25 every schedule gate is refused before a command is written", async () => {
  const config = makeConfig();
  const env = { AGENT_RELAY_PLATFORM: "slack", AGENT_RELAY_CONVERSATION_ID: "12" };
  const dispatch = async () => {
    throw new Error("a refused gate must not dispatch");
  };
  const cases = [
    [
      ["create", "--name", "n"],
      { env: { AGENT_RELAY_PLATFORM: "slack" }, stdin: Readable.from(["x"]) },
      "missing-target",
    ],
    [
      ["create", "--name", "n"],
      {
        env: {
          AGENT_RELAY_PLATFORM: "slack",
          AGENT_RELAY_CONVERSATION_ID: "1",
          AGENT_RELAY_LOOP_ROUND_ID: "2",
        },
        stdin: Readable.from(["x"]),
      },
      "two-targets",
    ],
    [["create"], { env, stdin: Readable.from(["x"]) }, "name-required"],
    [["create", "--name", "n"], { env, isTTY: true, stdin: Readable.from(["x"]) }, "stdin-is-tty"],
    [["create", "--name", "n", "--in", "soon"], { env, stdin: Readable.from(["x"]) }, "bad-time"],
    [
      ["create", "--name", "n", "--at", "not-a-date"],
      { env, stdin: Readable.from(["x"]) },
      "bad-time",
    ],
    [
      ["create", "--name", "n", "--grace", "whenever"],
      { env, stdin: Readable.from(["x"]) },
      "bad-grace",
    ],
    [
      ["create", "--name", "n"],
      { env, stdin: Readable.from(["x".repeat(8 * 1024 + 1)]) },
      "too-long",
    ],
  ];
  for (const [argv, deps, expected] of cases) {
    const result = await invoke(schedule, argv, config, {
      ...deps,
      isTTY: deps.isTTY ?? false,
      sendCommand: dispatch,
    });
    assert.equal(result.code, 3, `${argv.join(" ")} → ${expected}`);
    assert.match(
      result.err,
      new RegExp(`^refused: ${expected}$`, "m"),
      `${argv.join(" ")} → ${expected}`,
    );
  }
});

test("TC-SJ26 schedule cancel sends the name and a refused cancel is refused, not cancelled", async () => {
  const config = makeConfig();
  const env = { AGENT_RELAY_PLATFORM: "slack" };
  const seen = [];
  const refused = await invoke(schedule, ["cancel", "nightly"], config, {
    env,
    sendCommand: async (cfg, command) => (
      seen.push(command),
      { delivered: true, result: { ok: false, refused: "already-started" } }
    ),
  });
  assert.deepEqual(seen, [{ op: "cancel-schedule", name: "nightly" }]);
  assert.equal(refused.code, 3);
  assert.match(refused.err, /^refused: already-started$/m);

  const noName = await invoke(schedule, ["cancel"], config, {
    env,
    sendCommand: async () => {
      throw new Error("dispatched");
    },
  });
  assert.equal(noName.code, 3);
  assert.match(noName.err, /^refused: name-required$/m);
});

// ── notice: the daemon resolves the target; the CLI writes what it was told ─────────

test("TC-NT19 notice emit hands the channel and thread to the daemon unread and reports its refusal", async () => {
  configureTimeZone("Asia/Shanghai");
  const config = makeConfig();
  const seen = [];
  const posted = [];
  const adapter = { postNotice: async (...args) => (posted.push(args), { messageId: "m" }) };
  const ok = await invoke(
    notice,
    [
      "emit",
      "--text",
      "on the hour",
      "--title",
      "worklog",
      "--channel",
      "system",
      "--thread",
      "1.2",
    ],
    config,
    {
      adapter,
      sendCommand: async (cfg, command) => (
        seen.push(command),
        { delivered: true, result: { ok: true } }
      ),
    },
  );
  assert.equal(ok.code, 0);
  assert.equal(ok.out, "delivered\n");
  assert.match(seen[0].head, /^N9000:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00 worklog$/);
  assert.equal(seen[0].text, "on the hour");
  assert.equal(seen[0].channel, "system", "the group name travels as a name; the daemon maps it");
  assert.equal(seen[0].thread, "1.2");
  assert.equal(posted.length, 0, "a delivered notice is not posted twice");

  const refused = await invoke(
    notice,
    ["emit", "--text", "nowhere to go", "--thread", "9.9"],
    config,
    {
      adapter,
      sendCommand: async () => ({
        delivered: true,
        result: { ok: false, refused: "thread-unresolved" },
      }),
    },
  );
  assert.equal(refused.code, 3);
  assert.match(refused.err, /^refused: thread-unresolved$/m);
  assert.equal(posted.length, 0, "a refused notice is not posted by the fallback either");

  const offline = await invoke(notice, ["emit", "--text", "bypass"], config, {
    adapter,
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(offline.code, 0);
  assert.equal(offline.out, "sent 1\n");
  assert.equal(posted.length, 1);
  assert.equal(posted[0][1].group, "");
  assert.match(
    posted[0][0],
    /^N9000:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} External notice\nbypass$/,
  );
});

test("TC-NT20 a channel the config cannot name is refused before the daemon sees it", async () => {
  const config = makeConfig();
  const { code, err } = await invoke(notice, ["emit", "--text", "x", "--channel", "nope"], config, {
    sendCommand: async () => {
      throw new Error("dispatched");
    },
  });
  assert.equal(code, 3);
  assert.match(err, /^refused: bad-channel$/m);
});

test("TC-NT21 with no daemon the notice is posted directly, resolving the thread from the cache", async () => {
  const config = makeConfig();
  mkdirSync(join(config.configDir, "threads"), { recursive: true });
  writeFileSync(
    join(config.configDir, "threads", "C0CACHE__1796000000.000002.json"),
    JSON.stringify({ channel: "C0CACHE", thread: "1796000000.000002" }),
  );
  const posted = [];
  const adapter = {
    postNotice: async (text, options) => (
      posted.push({ text, options }),
      { messageId: "m-1", channel: options.channel }
    ),
  };
  const { code, out } = await invoke(
    notice,
    ["emit", "--text", "in the cache", "--thread", "1796000000.000002"],
    config,
    {
      adapter,
      sendCommand: async () => ({ delivered: false }),
    },
  );
  assert.equal(code, 0);
  assert.equal(out, "sent 1\n");
  assert.equal(posted.length, 1);
  assert.equal(posted[0].options.channel, "C0CACHE");

  const unknown = await invoke(
    notice,
    ["emit", "--text", "nowhere to go", "--thread", "111.000001"],
    config,
    {
      adapter,
      sendCommand: async () => ({ delivered: false }),
    },
  );
  assert.equal(unknown.code, 3);
  assert.match(unknown.err, /^refused: thread-unresolved$/m);
  assert.equal(posted.length, 1, "an unresolved thread posts nothing");
});

test("TC-NT23 notice get prints the stored body and says why it cannot", async () => {
  const config = makeConfig();
  const db = openStateDb(config.stateDb());
  db.query("INSERT INTO notices (id, message_id, sent_at, text, prompt) VALUES (?,?,?,?,?)").run(
    7,
    "m-7",
    Date.now(),
    "body",
    "how to do it",
  );
  db.close();
  const ok = await invoke(notice, ["get", "ntc-7"], config, {});
  assert.equal(ok.code, 0);
  assert.equal(ok.out, "body\n\n---\n\nhow to do it\n");
  const unknown = await invoke(notice, ["get", "8"], config, {});
  assert.equal(unknown.code, 3);
  assert.match(unknown.err, /^refused: no-payload$/m);
  const missing = await invoke(notice, ["get"], config, {});
  assert.equal(missing.code, 3);
  assert.match(missing.err, /^refused: notice-id-required$/m);
  const noDb = await invoke(
    notice,
    ["get", "7"],
    makeConfig({ stateDb: () => "/nonexistent/relay.db" }),
    {},
  );
  assert.equal(noDb.code, 3);
  assert.match(noDb.err, /^refused: no-state-db$/m);
  const badId = await invoke(notice, ["get", "abc"], config, {});
  assert.equal(badId.code, 3);
  assert.match(badId.err, /^refused: notice-id-invalid$/m);
});

// ── soul / conversation: answer shapes and the pending path ────────────────────────

test("TC-SL11 soul list and show print the daemon's rows, and pending when it is gone", async () => {
  const config = makeConfig();
  const seen = [];
  const listed = await invoke(soul, ["list"], config, {
    env: { AGENT_RELAY_CONVERSATION_ID: "5" },
    sendCommand: async (cfg, command) => (
      seen.push(command),
      {
        delivered: true,
        result: {
          ok: true,
          rows: [{ name: "reviewer", bytes: 12, edited: "2026-12-01", active: true }],
        },
      }
    ),
  });
  assert.deepEqual(seen, [{ op: "soul-list", conversationId: 5 }]);
  assert.equal(listed.out, "reviewer\t12B\t2026-12-01\tactive\n");
  const offline = await invoke(soul, ["list"], config, {
    env: {},
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(offline.code, 1);
  assert.equal(offline.out, "pending\n");
  const shown = await invoke(soul, ["show", "reviewer"], config, {
    env: {},
    sendCommand: async () => ({
      delivered: true,
      result: { ok: true, name: "reviewer", content: "strict" },
    }),
  });
  assert.equal(shown.out, `${JSON.stringify({ ok: true, name: "reviewer", content: "strict" })}\n`);
});

test("TC-CV13 conversation status prints the daemon's snapshot, and needs a turn", async () => {
  const config = makeConfig();
  const seen = [];
  const status = await invoke(conversation, ["status"], config, {
    env: { AGENT_RELAY_CONVERSATION_ID: "9" },
    sendCommand: async (cfg, command) => (
      seen.push(command),
      {
        delivered: true,
        result: {
          ok: true,
          conversation: 9,
          agent_session_id: "s-1",
          reset_pending: true,
          soul: "reviewer",
        },
      }
    ),
  });
  assert.deepEqual(seen, [{ op: "conversation-status", conversationId: 9 }]);
  assert.equal(status.code, 0);
  assert.deepEqual(JSON.parse(status.out), {
    ok: true,
    conversation: 9,
    agent_session_id: "s-1",
    reset_pending: true,
    soul: "reviewer",
  });
  const reload = await invoke(conversation, ["reload"], config, {
    env: { AGENT_RELAY_CONVERSATION_ID: "9" },
    sendCommand: async () => ({
      delivered: true,
      result: { ok: true, conversation: 9, session: "s-2" },
    }),
  });
  assert.deepEqual(JSON.parse(reload.out), {
    ok: true,
    conversation: 9,
    session: "s-2",
    takesEffect: "next-message",
  });
  const outside = await invoke(conversation, ["reload"], config, {
    env: {},
    sendCommand: async () => {
      throw new Error("dispatched");
    },
  });
  assert.equal(outside.code, 3);
  assert.match(outside.err, /^refused: not-in-turn$/m);
  const offline = await invoke(conversation, ["status"], config, {
    env: { AGENT_RELAY_CONVERSATION_ID: "9" },
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(offline.code, 1);
  assert.equal(offline.out, "pending\n");
});

// ── serve: the boot order that makes a restart safe ───────────────────────────────

function coreStub(calls, overrides = {}) {
  const record =
    (name, value = undefined) =>
    async () => {
      calls.push(name);
      return value;
    };
  return {
    pruneLogs: () => calls.push("prune"),
    drainCommands: record("drain"),
    checkRestart: record("restart"),
    startDueJobs: record("jobs"),
    startDueDeliveries: record("deliveries"),
    startDueLoops: record("loops"),
    recover: record("recover"),
    onReady: record("ready"),
    handle: (inbound) => calls.push(["handle", inbound.key]),
    ...overrides,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("TC-SV1 serve starts on a missing database and ignores a leftover JSON snapshot", async () => {
  const config = makeConfig();
  mkdirSync(config.configDir, { recursive: true });
  writeFileSync(join(config.configDir, "relay-slack.json"), JSON.stringify({ convs: {} }));
  const exits = [];
  const started = [];
  await serve(config, {
    exit: (code) => exits.push(code),
    on: () => {},
    setInterval: () => ({ unref() {} }),
    acquireLock: () => ({ release() {} }),
    createPlatform: () => ({ start: async () => started.push("start") }),
    createCore: () => coreStub([]),
  });
  assert.deepEqual(exits, []);
  assert.deepEqual(started, ["start"], "a missing database is a fresh database, never a refusal");
});

test("TC-SV2 serve refuses a second instance instead of racing it", async () => {
  const config = makeConfig();
  openStateDb(config.stateDb()).close();
  const exits = [];
  const logs = [];
  const started = [];
  await serve(config, {
    log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
    exit: (code) => exits.push(code),
    on: () => {},
    setInterval: () => ({ unref() {} }),
    acquireLock: () => null,
    createPlatform: () => ({ start: async () => started.push("start") }),
    createCore: () => coreStub([]),
  });
  assert.deepEqual(exits, [1]);
  assert.deepEqual(started, []);
  assert.match(logs.join(""), /serve-lock another instance already serves slack/);
});

test("TC-SV3 serve boots once: recover, then one tick per drain phase, and shutdown releases", async () => {
  const config = makeConfig();
  openStateDb(config.stateDb()).close();
  const calls = [];
  const core = coreStub(calls);
  const intervals = [];
  const handlers = {};
  const exits = [];
  let ready = null;
  let platformDeps = null;
  const platform = {
    start: async ({ onMessage, onReady }) => {
      onMessage({ key: "th-1" });
      ready = onReady;
      onReady();
    },
  };
  const lock = { release: () => calls.push("release") };
  const built = await serve(config, {
    on: (event, handler) => (handlers[event] = handler),
    exit: (code) => exits.push(code),
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return { unref() {} };
    },
    acquireLock: () => lock,
    createPlatform: ({ deps: given }) => {
      platformDeps = given;
      return platform;
    },
    createCore: () => core,
  });
  assert.equal(built.core, core);
  assert.ok(platformDeps?.repos, "the adapter receives the repository from the composition root");
  await settle();
  assert.deepEqual(calls, [
    "prune",
    ["handle", "th-1"],
    "ready",
    "recover",
    "drain",
    "restart",
    "jobs",
    "deliveries",
    "loops",
  ]);
  assert.deepEqual(
    intervals.map((entry) => entry.ms),
    [86_400_000, 15_000],
    "the prune interval and the tick interval",
  );
  assert.equal(Object.keys(handlers).sort().join(","), "SIGHUP,SIGINT,SIGTERM,beforeExit,exit");

  // A second ready must not start a second tick loop; the boot happens once.
  ready();
  await settle();
  assert.equal(intervals.length, 2);

  handlers.exit();
  assert.deepEqual(calls.slice(-1), ["release"]);
  handlers.SIGTERM();
  assert.deepEqual(calls.slice(-1), ["release"]);
  assert.deepEqual(exits, [0]);
});

test("TC-SV9 serve hands an upgrade host to the core and checks it after each tick", async () => {
  const config = makeConfig();
  openStateDb(config.stateDb()).close();
  const calls = [];
  const host = { runningVersion: "0.2.0" };
  let given = null;
  const core = coreStub(calls, {
    checkUpgrade: async () => {
      calls.push("upgrade");
      return "current";
    },
  });
  const built = await serve(config, {
    on: () => {},
    exit: () => {},
    setInterval: () => ({ unref() {} }),
    acquireLock: () => ({ release() {} }),
    createPlatform: () => ({ start: async ({ onReady }) => onReady() }),
    createCore: ({ deps }) => {
      given = deps.upgradeHost;
      return core;
    },
    upgradeHost: host,
  });
  await settle();
  assert.equal(given, host);
  assert.deepEqual(calls.slice(-2), ["loops", "upgrade"]);
  built.shutdown();
});

test("TC-SV8 an emptied event loop is logged once and anchored instead of exiting", async () => {
  const config = makeConfig();
  openStateDb(config.stateDb()).close();
  const calls = [];
  const intervals = [];
  const handlers = {};
  const logs = [];
  await serve(config, {
    log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
    on: (event, handler) => (handlers[event] = handler),
    exit: () => {},
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return { unref() {} };
    },
    acquireLock: () => ({ release() {} }),
    createPlatform: () => ({ start: async () => {} }),
    createCore: () => coreStub(calls),
  });
  await settle();
  handlers.beforeExit();
  handlers.beforeExit();
  assert.match(logs.join("\n"), /loop-drained the event loop emptied/);
  const anchors = intervals.filter((entry) => entry.ms === 60_000);
  assert.equal(anchors.length, 1, "a drained loop is anchored once, not per drain");
  const dayLog = join(config.logDir, "slack", `${localDay(Date.now())}.jsonl`);
  assert.match(readFileSync(dayLog, "utf8"), /"event":"loop-drained"/);
});

test("TC-SV4 a failed recover is logged and the daemon keeps ticking", async () => {
  const config = makeConfig();
  openStateDb(config.stateDb()).close();
  const logs = [];
  const calls = [];
  const core = coreStub(calls, {
    recover: async () => {
      calls.push("recover");
      throw new Error("state is unreadable");
    },
  });
  await serve(config, {
    log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
    on: () => {},
    exit: () => {},
    setInterval: () => ({ unref() {} }),
    acquireLock: () => ({ release() {} }),
    createPlatform: () => ({ start: async ({ onReady }) => onReady() }),
    createCore: () => core,
  });
  await settle();
  assert.deepEqual(calls, [
    "prune",
    "ready",
    "recover",
    "drain",
    "restart",
    "jobs",
    "deliveries",
    "loops",
  ]);
  assert.match(logs.join(""), /recover .*state is unreadable/);
});

test("TC-SV5 a command file landing wakes a drain before the next tick", async () => {
  const config = makeConfig();
  openStateDb(config.stateDb()).close();
  const calls = [];
  const core = coreStub(calls);
  let fire = null;
  await serve(config, {
    on: () => {},
    exit: () => {},
    setInterval: () => ({ unref() {} }),
    acquireLock: () => ({ release() {} }),
    createPlatform: () => ({ start: async ({ onReady }) => onReady() }),
    createCore: () => core,
    watch: (_dir, handler) => {
      fire = handler;
      return { unref() {}, close() {} };
    },
  });
  await settle();
  assert.equal(typeof fire, "function", "the daemon watches the command directory");
  const drainsBefore = calls.filter((call) => call === "drain").length;
  fire();
  const deadline = Date.now() + 500;
  while (calls.filter((call) => call === "drain").length <= drainsBefore && Date.now() < deadline)
    await settle();
  assert.ok(
    calls.filter((call) => call === "drain").length > drainsBefore,
    "the watch wakes a drain without waiting for the 15s tick",
  );
});

test("TC-SV7 a woken drain checks a pending restart right after it, without waiting for the 15s tick", async () => {
  const config = makeConfig();
  openStateDb(config.stateDb()).close();
  const calls = [];
  const core = coreStub(calls);
  let fire = null;
  await serve(config, {
    on: () => {},
    exit: () => {},
    setInterval: () => ({ unref() {} }),
    acquireLock: () => ({ release() {} }),
    createPlatform: () => ({ start: async ({ onReady }) => onReady() }),
    createCore: () => core,
    watch: (_dir, handler) => {
      fire = handler;
      return { unref() {}, close() {} };
    },
  });
  await settle();
  const before = calls.length;
  fire();
  const deadline = Date.now() + 500;
  while (!calls.slice(before).includes("restart") && Date.now() < deadline) await settle();
  assert.deepEqual(calls.slice(before, before + 2), ["drain", "restart"]);
});

test("TC-SV6 serve logs a platform ConfigError and exits 1", async () => {
  const config = makeConfig();
  const exits = [];
  const logs = [];
  await serve(config, {
    log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
    on: () => {},
    exit: (code) => exits.push(code),
    setInterval: () => ({ unref() {} }),
    acquireLock: () => ({ release() {} }),
    createPlatform: () => ({
      start: async () => {
        throw new ConfigError("missing-config: no bots");
      },
    }),
    createCore: () => coreStub([]),
  });
  assert.deepEqual(exits, [1]);
  assert.match(logs.join(""), /config missing-config: no bots/);
});

// ── the plumbing under the commands ───────────────────────────────────────────────

test("TC-CM1 an unreadable or undeletable result file never counts as delivered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-cmd-bad-"));
  const config = { commandDir: () => join(dir, "slack") };
  const garbage = await sendCommand(
    config,
    { op: "cancel-job", job: "j" },
    {
      waitMs: 1_000,
      sleep: async () => {
        for (const name of readdirSync(join(dir, "slack"))) {
          if (name.endsWith(".json"))
            writeFileSync(join(dir, "slack", `${name}.result`), "{not json");
        }
      },
    },
  );
  assert.equal(garbage.delivered, false);
  assert.equal(garbage.result, null);

  const dir2 = mkdtempSync(join(tmpdir(), "relay-cmd-locked-"));
  const locked = { commandDir: () => join(dir2, "slack") };
  const result = await sendCommand(
    locked,
    { op: "cancel-job", job: "j" },
    {
      waitMs: 1_000,
      sleep: async () => {
        for (const name of readdirSync(join(dir2, "slack"))) {
          if (!name.endsWith(".json")) continue;
          const file = join(dir2, "slack", `${name}.result`);
          writeFileSync(file, JSON.stringify({ ok: true }));
          chmodSync(join(dir2, "slack"), 0o500);
        }
      },
    },
  );
  chmodSync(join(dir2, "slack"), 0o700);
  assert.equal(
    result.delivered,
    true,
    "the answer was read even when the file could not be removed",
  );
  assert.deepEqual(result.result, { ok: true });
});

test("TC-CM2 reportSent prints pending and exits 1 when the daemon did not answer", () => {
  const cli = makeCliIo();
  assert.equal(reportSent({ delivered: false }, "cancelled", cli.io), false);
  assert.equal(cli.code(), 1);
  assert.deepEqual(cli.out, ["pending\n"]);
});

test("TC-CM3 a notice that cannot reach the command directory still falls back to a direct post", async () => {
  const config = makeConfig();
  const posted = [];
  const adapter = {
    postNotice: async (text, options) => (posted.push(options), { messageId: "m" }),
  };
  const logs = [];
  setLog((level, ...parts) => logs.push([level, ...parts].join(" ")));
  const sent = await emitNotice(config, "body", {
    group: "system",
    dispatch: async () => {
      throw new Error("queue is gone");
    },
    adapter,
  });
  assert.equal(sent.delivered, false);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].group, "system");
  assert.match(logs.join(""), /notice-command queue is gone/);
});

test("TC-MAIN1 every command in the index has a handler, and the handler is the one that runs", async () => {
  const config = makeConfig();
  const names = COMMANDS.map((descriptor) => descriptor.name);
  assert.deepEqual(new Set(names).size, names.length, "no command is listed twice in the index");
  assert.ok(
    COMMANDS.every((command) => typeof command.run === "function"),
    "a command the index lists must reach a handler",
  );
  const registered = new Cli()
    .program()
    .commands.map((command) => command.name())
    .sort();
  assert.deepEqual(
    registered,
    [...names].sort(),
    "the index and the dispatcher register the same commands",
  );
  const cases = [
    [["job", "cancel"], 3, /refused: missing-id/],
    [["schedule", "cancel"], 3, /refused: bad-platform/],
    [["loop", "log", "loop-slack-1"], 0, null],
    [["restart", "--wait", "soon"], 3, /refused: wait-invalid/],
    [["thread", "read"], 0, /"error": "no-thread-in-env"/],
    [["notice", "get"], 3, /refused: notice-id-required/],
    [["soul", "frobnicate"], 3, /refused: unknown-verb/],
    [["conversation", "reload"], 3, /refused: not-in-turn/],
    [["stall"], 3, /refused: unknown-command/],
    [["frobnicate"], 3, /refused: unknown-verb/],
  ];
  const cli = makeCliIo();
  const savedEnv = { platform: process.env.AGENT_RELAY_PLATFORM, bot: process.env.AGENT_RELAY_BOT };
  delete process.env.AGENT_RELAY_PLATFORM;
  delete process.env.AGENT_RELAY_BOT;
  try {
    for (const [argv, code, pattern] of cases) {
      cli.reset();
      const history = { findRound: () => null, listRounds: () => [] };
      await new Cli({ config, io: cli.io, history }).run(argv);
      assert.equal(cli.code(), code, argv.join(" "));
      if (pattern) assert.match([...cli.out, ...cli.err].join(""), pattern, argv.join(" "));
    }
  } finally {
    if (savedEnv.platform === undefined) delete process.env.AGENT_RELAY_PLATFORM;
    else process.env.AGENT_RELAY_PLATFORM = savedEnv.platform;
    if (savedEnv.bot === undefined) delete process.env.AGENT_RELAY_BOT;
    else process.env.AGENT_RELAY_BOT = savedEnv.bot;
  }
});

test("TC-LB4 an action the registry knows but the dispatcher does not implement is refused", async () => {
  const config = makeConfig();
  LOOP_ACTIONS.add("frobnicate");
  const cliIo = makeCliIo();
  try {
    await loop.run({ verb: "frobnicate", positional: ["loop-slack-1"], flags: {} }, config, {
      sendCommand: async () => ({
        delivered: true,
        result: { ok: true, loops: { "loop-slack-1": { id: "loop-slack-1", state: "armed" } } },
      }),
      io: cliIo.io,
    });
    assert.equal(cliIo.code(), 3);
    assert.match(cliIo.err.join(""), /refused: unknown-verb/);
  } finally {
    LOOP_ACTIONS.delete("frobnicate");
  }
});

test("TC-SL12 soul show and load say pending when the daemon did not answer", async () => {
  const config = makeConfig();
  const show = await invoke(soul, ["show", "reviewer"], config, {
    env: {},
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(show.code, 1);
  assert.equal(show.out, "pending\n");

  const load = await invoke(soul, ["load", "reviewer"], config, {
    env: { AGENT_RELAY_CONVERSATION_ID: "5" },
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(load.code, 1);
  assert.equal(load.out, "pending\n");

  const refused = await invoke(soul, ["show", "reviewer"], config, {
    env: {},
    sendCommand: async () => ({ delivered: true, result: { ok: false, refused: "unknown-soul" } }),
  });
  assert.equal(refused.code, 3);
  assert.match(refused.err, /refused: unknown-soul/);
});

test("TC-MAIN2 the serve entry runs the daemon with the dependencies it was handed", async () => {
  const config = makeConfig();
  openStateDb(config.stateDb()).close();
  const calls = [];
  await new ServeCommand(serve).run({ verb: "serve", positional: [], flags: {} }, config, {
    serve: {
      on: () => {},
      exit: () => {},
      setInterval: () => ({ unref() {} }),
      acquireLock: () => ({ release: () => calls.push("release") }),
      createPlatform: () => ({ start: async ({ onReady }) => onReady() }),
      createCore: () => coreStub(calls),
    },
  });
  await settle();
  assert.deepEqual(calls, [
    "prune",
    "ready",
    "recover",
    "drain",
    "restart",
    "jobs",
    "deliveries",
    "loops",
  ]);
});

test("TC-NT24 an unknown thread with no cache is unresolved, and a broken cache entry falls back to its filename", async () => {
  const config = makeConfig();
  const adapter = {
    postNotice: async (text, options) => ({ messageId: "m", channel: options.channel }),
  };
  // No threads directory at all.
  const none = await invoke(notice, ["emit", "--text", "x", "--thread", "1.2"], config, {
    adapter,
    sendCommand: async () => ({ delivered: false }),
  });
  assert.equal(none.code, 3);
  assert.match(none.err, /^refused: thread-unresolved$/m);

  // A cache file whose body cannot be parsed: its name still carries the channel.
  const threads = join(config.configDir, "threads");
  mkdirSync(threads, { recursive: true });
  writeFileSync(join(threads, "C0CACHE__1796000000.000003.json"), "not json");
  const posted = [];
  const withBroken = {
    postNotice: async (text, options) => (posted.push(options), { messageId: "m" }),
  };
  const ok = await invoke(
    notice,
    ["emit", "--text", "x", "--thread", "1796000000.000003"],
    config,
    {
      adapter: withBroken,
      sendCommand: async () => ({ delivered: false }),
    },
  );
  assert.equal(ok.code, 0);
  assert.equal(posted[0].channel, "C0CACHE");
});

test("TC-GATE1 no read command touches a state document — the daemon is the only source", async () => {
  const config = makeConfig();
  const daemon = (result) => async () => ({ delivered: true, result: { ok: true, ...result } });
  const jobRes = await invoke(job, ["list"], config, {
    sendCommand: daemon({ rows: ["running\tjob-1\tth-1\t-\t-\tdemo"] }),
  });
  assert.equal(jobRes.code, 0);
  assert.match(jobRes.out, /job-1/);

  const redeliver = await invoke(job, ["redeliver", "th-1"], config, {
    sendCommand: daemon({ outcome: "delivered" }),
  });
  assert.equal(redeliver.code, 0);
  assert.match(redeliver.out, /redelivered/);

  const schedRes = await invoke(schedule, ["list"], config, {
    env: { AGENT_RELAY_PLATFORM: "slack" },
    sendCommand: daemon({ rows: ["scheduled\tjob-2\tth-1\tn1\t-\t/p.md"] }),
  });
  assert.equal(schedRes.code, 0);

  const loops = await invoke(loop, ["list"], config, {
    sendCommand: daemon({
      loops: { "loop-slack-1": { id: "loop-slack-1", state: "armed", cron: "0 9 * * *" } },
    }),
  });
  assert.equal(loops.code, 0);
  assert.match(loops.out, /loop-slack-1/);

  const restartRes = await invoke(restart, ["status"], config, {
    sendCommand: daemon({ restart: null }),
  });
  assert.equal(restartRes.code, 0);
  assert.match(restartRes.out, /nothing pending/);

  const soulRes = await invoke(soul, ["list"], config, {
    env: {},
    sendCommand: daemon({ rows: [] }),
  });
  assert.equal(soulRes.code, 0);

  const convRes = await invoke(conversation, ["status"], config, {
    env: { AGENT_RELAY_CONVERSATION_ID: "1" },
    sendCommand: daemon({ conversation: 1 }),
  });
  assert.equal(convRes.code, 0);

  const noticeRes = await invoke(notice, ["emit", "--text", "x", "--channel", "system"], config, {
    sendCommand: daemon({}),
  });
  assert.equal(noticeRes.code, 0);
  assert.equal(noticeRes.out, "delivered\n");
});

// ── up / down / status: the daemon's own lifecycle, without a supervisor's shell ──

async function runLifecycle(handler, config, deps = {}) {
  const cli = makeCliIo();
  await handler(config, { ...deps, io: cli.io });
  return { code: cli.code(), out: cli.out.join(""), err: cli.err.join("") };
}

// A platform with no supervisor: the shape `serviceFor` returns off the three supported
// platforms, so a status test that is not about the supervisor stays deterministic.
function noneService() {
  return {
    kind: "none",
    async status() {
      return { kind: "none", installed: false, active: false };
    },
    async start() {
      return { ok: false, error: "no-supervisor" };
    },
    async stop() {
      return { ok: false, error: "no-supervisor" };
    },
    async install() {
      return { ok: false, error: "no-supervisor" };
    },
    async uninstall() {
      return { ok: false, error: "no-supervisor" };
    },
  };
}

function lifecycleService({
  installed = true,
  active = false,
  calls = [],
  startOk = true,
  stopOk = true,
  legacy = [],
} = {}) {
  return {
    kind: "systemd",
    async status() {
      return { kind: "systemd", installed, active, legacy };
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

function withLiveLock(config) {
  writeFileSync(join(config.configDir, "serve-slack.pid"), `${process.pid}\n`);
}

test("TC-UP1 up is idempotent: a live pid lock is reported, not raced", async () => {
  const config = makeConfig();
  withLiveLock(config);
  const calls = [];
  const { code, out } = await runLifecycle(upCommand, config, {
    service: lifecycleService({ calls }),
  });
  assert.equal(code, 0);
  assert.equal(out, `already running (pid ${process.pid})\n`);
  assert.deepEqual(calls, [], "the supervisor is not touched while the daemon runs");
});

test("TC-UP2 without a supervisor, up detaches a serve of its own and waits for the lock", async () => {
  const config = makeConfig();
  const spawned = [];
  const { code, out } = await runLifecycle(upCommand, config, {
    service: noneService(),
    spawn: (bin, args, options) => (spawned.push({ bin, args, options }), { unref() {} }),
    waitForLock: async () => 4242,
  });
  assert.equal(code, 0);
  assert.equal(out, "started (pid 4242)\n");
  assert.equal(spawned.length, 1);
  assert.deepEqual(
    spawned[0].args,
    [selfCommand()[1], "serve"],
    "the detached serve is this tree's own CLI",
  );
  assert.equal(spawned[0].options.detached, true);
});

test("TC-SVC1 service install passes injected deps through to the ledger backfill", async () => {
  const config = makeConfig();
  const cli = makeCliIo();
  const seen = [];
  await service.handle(["install"], config, {
    io: cli.io,
    service: {
      kind: "systemd",
      async install() {
        return { ok: true };
      },
    },
    legacyImport: (dir) => {
      seen.push(dir);
      return 2;
    },
  });
  assert.equal(cli.code(), 0);
  assert.deepEqual(seen, [config.loopHistoryDir]);
  assert.match(cli.out.join(""), /ledger: 2 round entries in the state db\n/);
});

test("TC-SVC27 service install leaves the state db alone while the daemon runs", async () => {
  const config = makeConfig();
  withLiveLock(config);
  const cli = makeCliIo();
  const seen = [];
  await service.handle(["install"], config, {
    io: cli.io,
    service: { kind: "systemd", install: async () => ({ ok: true }) },
    legacyImport: (dir) => {
      seen.push(dir);
      return 2;
    },
  });
  assert.equal(cli.code(), 0);
  assert.deepEqual(seen, []);
  assert.match(cli.out.join(""), /ledger: backfill left to the next daemon start\n/);
});

test("TC-UP3 with a supervisor installed, up starts the service and waits for the lock", async () => {
  const config = makeConfig();
  const calls = [];
  const spawned = [];
  const { code, out } = await runLifecycle(upCommand, config, {
    service: lifecycleService({ calls }),
    spawn: (bin, args) => (spawned.push({ bin, args }), { unref() {} }),
    waitForLock: async () => 4242,
  });
  assert.equal(code, 0);
  assert.equal(out, "started (pid 4242)\n");
  assert.deepEqual(calls, ["start"]);
  assert.equal(
    spawned.length,
    0,
    "the supervisor starts it, the CLI does not detach a second serve",
  );
});

test("TC-UP4 a service that will not start is reported, not waited out", async () => {
  const config = makeConfig();
  const { code, out } = await runLifecycle(upCommand, config, {
    service: lifecycleService({ startOk: false }),
    waitForLock: async () => null,
  });
  assert.equal(code, 1);
  assert.equal(out, "service start failed: start failed\n");
});

test("TC-UP5 nothing came up: the lock never appeared, and up says so", async () => {
  const config = makeConfig();
  const { code, out } = await runLifecycle(upCommand, config, {
    service: noneService(),
    spawn: () => ({ unref() {} }),
    waitForLock: async () => null,
  });
  assert.equal(code, 1);
  assert.equal(out, "did not start\n");
});

test("TC-DOWN1 down on nothing is a no-op, not a refusal", async () => {
  const config = makeConfig();
  const { code, out } = await runLifecycle(downCommand, config, {});
  assert.equal(code, 0);
  assert.equal(out, "not running\n");
});

test("TC-DOWN2 without a supervisor, down asks the daemon to flush and exit", async () => {
  const config = makeConfig();
  withLiveLock(config);
  const seen = [];
  const { code, out } = await runLifecycle(downCommand, config, {
    service: noneService(),
    sendCommand: async (cfg, command) => (
      seen.push(command),
      { delivered: true, result: { ok: true } }
    ),
    waitLockGone: async () => true,
  });
  assert.equal(code, 0);
  assert.equal(out, `stopped (pid ${process.pid})\n`);
  assert.deepEqual(
    seen,
    [{ op: "stop" }],
    "the daemon leaves through the front door: flush, exit 0",
  );
});

test("TC-DOWN3 with a supervisor installed, down stops the service", async () => {
  const config = makeConfig();
  withLiveLock(config);
  const calls = [];
  const { code, out } = await runLifecycle(downCommand, config, {
    service: lifecycleService({ calls }),
    waitLockGone: async () => true,
  });
  assert.equal(code, 0);
  assert.equal(out, `stopped (pid ${process.pid})\n`);
  assert.deepEqual(calls, ["stop"]);
});

test("TC-DOWN4 a daemon that ignores the request gets SIGTERM, and one that ignores that is reported", async () => {
  const config = makeConfig();
  withLiveLock(config);
  const killed = [];
  let calls = 0;
  const recovered = await runLifecycle(downCommand, config, {
    service: noneService(),
    sendCommand: async () => ({ delivered: false }),
    waitLockGone: async () => (calls += 1) > 1,
    kill: (pid) => killed.push(pid),
  });
  assert.equal(recovered.code, 0);
  assert.equal(recovered.out, `stopped (pid ${process.pid})\n`);
  assert.deepEqual(
    killed,
    [process.pid],
    "the timeout ends in SIGTERM, which the daemon flushes on",
  );

  const stubborn = await runLifecycle(downCommand, config, {
    service: noneService(),
    sendCommand: async () => ({ delivered: false }),
    waitLockGone: async () => false,
    kill: () => {},
  });
  assert.equal(stubborn.code, 1);
  assert.equal(stubborn.out, `still running (pid ${process.pid})\n`);
});

test("TC-ST1 status reads the pid lock as process identity, and says what keeps it alive", async () => {
  const config = makeConfig();
  withLiveLock(config);
  const { code, out } = await runLifecycle(statusCommand, config, { service: noneService() });
  assert.equal(code, 0);
  assert.equal(out, `running (pid ${process.pid})\nservice: none installed\n`);
});

test(
  "TC-ST5 status does not mistake a recycled pid for the daemon",
  { skip: process.platform !== "linux" },
  async () => {
    const config = makeConfig();
    writeFileSync(join(config.configDir, "serve-slack.pid"), `${process.pid} 1\n`);
    const { code, out } = await runLifecycle(statusCommand, config, { service: noneService() });
    assert.equal(code, 1);
    assert.equal(out, "not running\nservice: none installed\n");
  },
);

test("TC-ST2 status when nothing runs answers not running, exit 1", async () => {
  const config = makeConfig();
  const { code, out } = await runLifecycle(statusCommand, config, { service: noneService() });
  assert.equal(code, 1);
  assert.equal(out, "not running\nservice: none installed\n");
});

test("TC-ST3 status names the supervisor and whether it is active", async () => {
  const config = makeConfig();
  withLiveLock(config);
  const { code, out } = await runLifecycle(statusCommand, config, {
    service: lifecycleService({ installed: true, active: true }),
  });
  assert.equal(code, 0);
  assert.equal(out, `running (pid ${process.pid})\nservice: systemd, installed, active\n`);
});

test("TC-ST4 a legacy template instance is named by status and by up, so it is not mistaken for the daemon", async () => {
  const config = makeConfig();
  withLiveLock(config);
  const svcFixture = lifecycleService({
    installed: true,
    active: true,
    legacy: ["agent-relay@slack.service"],
  });
  const status = await runLifecycle(statusCommand, config, { service: svcFixture });
  assert.equal(status.code, 0);
  assert.match(
    status.out,
    /service: systemd, installed, active\nlegacy unit still enabled: agent-relay@slack\.service — retire it with `systemctl --user disable --now agent-relay@slack\.service`/,
  );

  const up = await runLifecycle(upCommand, config, { service: svcFixture });
  assert.equal(up.code, 0);
  assert.match(
    up.out,
    new RegExp(
      `^already running \\(pid ${process.pid}\\)\\nlegacy unit still enabled: agent-relay@slack\\.service`,
    ),
  );
});
