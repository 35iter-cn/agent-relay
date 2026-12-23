import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EXIT_CODES, createProgram, indexHelp } from "../src/cli/command.mjs";
import { handleRestartCommand } from "../src/cli/restart.mjs";
import { COMMANDS, main } from "../src/cli/index.mjs";

// One flag, two pages: the index and one page per command. Everything below is a
// command line a person or an agent actually types.

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "relay-command-"));
  const configDir = join(root, ".config/agent-relay");
  mkdirSync(configDir, { recursive: true });
  return { root, configDir, state: join(configDir, "relay-slack.json") };
}

async function cli(argv, box = sandbox()) {
  const out = [];
  const err = [];
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  const saved = { HOME: process.env.HOME, AGENT_RELAY_CONFIG_DIR: process.env.AGENT_RELAY_CONFIG_DIR };
  process.stdout.write = (chunk) => (out.push(String(chunk)), true);
  process.stderr.write = (chunk) => (err.push(String(chunk)), true);
  process.exitCode = 0;
  process.env.HOME = box.root;
  process.env.AGENT_RELAY_CONFIG_DIR = box.configDir;
  try {
    await main(argv);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    process.env.HOME = saved.HOME;
    if (saved.AGENT_RELAY_CONFIG_DIR === undefined) delete process.env.AGENT_RELAY_CONFIG_DIR;
    else process.env.AGENT_RELAY_CONFIG_DIR = saved.AGENT_RELAY_CONFIG_DIR;
  }
  const code = process.exitCode ?? 0;
  process.exitCode = 0;
  return { code, out: out.join(""), err: err.join(""), box };
}

test("TC-CL1 a bare agent-relay and -h both answer with the index, on stdout, exit 0", async () => {
  for (const argv of [[], ["-h"], ["--help"]]) {
    const { code, out, err } = await cli(argv);
    assert.equal(code, 0, `${argv.join(" ") || "(bare)"} is a success`);
    assert.equal(err, "", "the page is an answer, not a diagnostic");
    assert.match(out, /^agent-relay — /);
    for (const { name } of COMMANDS) assert.match(out, new RegExp(`^ {2}${name} `, "m"), `${name} is on the index`);
    assert.match(out, /agent-relay <command> --help/, "the index says where the detail is");
  }
});

test("TC-CL2 every command answers -h with its own page, and the index lists exactly what dispatch accepts", async () => {
  const accepted = createProgram({ descriptors: COMMANDS }).commands.map((command) => command.name()).sort();
  assert.deepEqual(accepted, COMMANDS.map(({ name }) => name).sort(), "the index and the dispatcher agree");
  for (const name of ["job", "schedule", "loop", "restart", "thread", "notice"]) {
    const { code, out } = await cli([name, "-h"]);
    assert.equal(code, 0, `${name} -h`);
    assert.match(out, new RegExp(`^agent-relay ${name} — `), `${name} prints its own page`);
  }
});

test("TC-CL3 restart -h answers with the page and requests nothing; a bare restart still asks", async () => {
  const help = await cli(["restart", "-h"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /^agent-relay restart — /);
  assert.equal(existsSync(help.box.state), false, "asking for help never touches state");

  const box = sandbox();
  const sent = [];
  const config = { options: {}, stateFile: () => box.state, commandDir: () => join(box.configDir, "cmd") };
  await handleRestartCommand(["restart", "--wait", "30m", "--reason", "smoke"], config, () => {}, {
    sendCommand: async (cfg, command) => (sent.push({ command }), { delivered: true, result: { request: 1 } }),
    service: { kind: "systemd", status: async () => ({ kind: "systemd", installed: true, active: true }) },
  });
  assert.equal(process.exitCode, 0);
  process.exitCode = 0;
  assert.deepEqual(sent.map(({ command }) => ({ op: command.op, waitMs: command.waitMs, reason: command.reason })), [
    { op: "restart", waitMs: 1800000, reason: "smoke" },
  ], "the request goes to the daemon; the daemon owns the slot");
});

test("TC-CL4 the help verb is gone: refused with the reason and one line pointing at help", async () => {
  for (const argv of [["job", "help"], ["job", "help", "cancel"], ["loop", "help"], ["schedule", "help"], ["restart", "help"]]) {
    const { code, err } = await cli(argv);
    assert.equal(code, 3, argv.join(" "));
    const lines = err.trimEnd().split("\n");
    assert.match(lines[0], /^refused: (unknown-verb|unknown-flag)/, `${argv.join(" ")} names the reason`);
    assert.equal(lines[1], "hint: agent-relay --help", `${argv.join(" ")} points at the help`);
  }
});

test("TC-CL5 an unknown flag, a missing argument and an extra verb keep their reason, hint and exit code", async () => {
  const bogus = await cli(["loop", "list", "--bogus"]);
  assert.equal(bogus.code, 3);
  assert.match(bogus.err, /error: unknown option '--bogus'/);
  assert.match(bogus.err, /hint: agent-relay --help/);

  const serve = COMMANDS.find((command) => command.name === "serve");
  assert.equal(serve.usage, "serve", "serve takes no platform argument");

  const unknown = await cli(["frobnicate"]);
  assert.equal(unknown.code, 3);
  assert.match(unknown.err, /refused: unknown-verb/);
  assert.match(unknown.err, /hint: agent-relay --help/);

  assert.deepEqual(Object.values(EXIT_CODES).filter((code) => ![0, 3].includes(code)), [], "the table stays 0/1/2/3");
});

test("TC-CL6 no page teaches a help verb, and every page is one screen of actions", async () => {
  for (const argv of [["job", "-h"], ["schedule", "-h"], ["loop", "-h"], ["restart", "-h"], ["thread", "-h"], ["notice", "-h"]]) {
    const { out } = await cli(argv);
    assert.doesNotMatch(out, /(job|schedule|loop|restart|thread|notice) help \[<verb>\]/, `${argv[0]} teaches no help verb`);
    assert.doesNotMatch(out, /^commands:/m, `${argv[0]} is one page, not an index`);
  }
  assert.doesNotMatch(indexHelp(COMMANDS), /help \[<verb>\]/);
});

test("TC-CL7 --version answers with the version the package landed with", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const argv of [["--version"], ["-V"]]) {
    const { code, out, err } = await cli(argv);
    assert.equal(code, 0, `${argv[0]} is a success`);
    assert.equal(err, "", "the version is an answer, not a diagnostic");
    assert.equal(out.trim(), pkg.version, `${argv[0]} reads package.json`);
  }
});
