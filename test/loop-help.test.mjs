import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleLoopCommand, LOOP_ACTIONS } from "../src/cli/cli.mjs";
import { LOOP_VERBS, loopHelp } from "../src/domain/loops/help.mjs";

function makeConfig() {
  const dir = mkdtempSync(join(tmpdir(), "relay-loophelp-"));
  const configDir = join(dir, ".config/agent-relay");
  return {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    loopHistoryDir: join(configDir, "loops"),
    stateFile: () => join(configDir, "relay-fake.json"),
    commandDir: () => join(configDir, "relay-fake.cmd"),
  };
}

async function run(argv, config, sent = []) {
  const out = [];
  const write = (chunk) => (out.push(String(chunk)), true);
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = write;
  process.stderr.write = write;
  process.exitCode = 0;
  const dispatch = async (cfg, command) => (sent.push({ command }), { delivered: true });
  try {
    await handleLoopCommand(argv, config, () => {}, { sendCommand: dispatch, env: {} });
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { code, out: out.join("") };
}

test("TC-LH1 the page lists every action plus flow, schedule, prompt, limits and exit", async () => {
  const config = makeConfig();
  for (const argv of [[], ["--help"], ["-h"]]) {
    const { code, out } = await run(argv, config);
    assert.equal(code, 0, `${argv.join(" ") || "(bare)"} is a success`);
    assert.equal(out.split("\n").filter((line) => line.startsWith("usage:")).length, 1, "one usage label");
    for (const { usage } of LOOP_VERBS) {
      const first = `  ${usage.split("\n")[0]}`;
      assert.ok(out.includes(first), `missing usage: ${first}`);
    }
    for (const heading of ["flow:", "schedule:", "prompt:", "limits:", "exit:"]) assert.ok(out.includes(heading), heading);
    assert.match(out, /min hour dom mon dow/);
    assert.match(out, /skipped points are not caught up/);
    assert.match(out, /20 loops per platform/);
    assert.match(out, /refused:<reason>/);
    assert.match(out, /example:/);
    assert.doesNotMatch(out, /--every/);
    assert.doesNotMatch(out, /--at </);
    assert.doesNotMatch(out, /job start/);
    assert.doesNotMatch(out, /--to </);
    assert.doesNotMatch(out, /refused:stdin-is-tty|refused:name-taken|refused:too-many-loops|refused:prompt-file-not-canonical/);
  }
});

test("TC-LH2 asking for help from any action answers with the command's page", async () => {
  const config = makeConfig();
  const sent = [];
  const { code, out } = await run(["create", "--help"], config, sent);
  assert.equal(code, 0);
  assert.match(out, /loop create --slug/);
  assert.doesNotMatch(out, /--prompt-file|--allow-inline/);
  assert.match(out, /prompts\/loops\/<id>\/prompt\.md/);
  assert.match(out, /flow:/, "the page is the whole manual, not one block");
  assert.match(out, /20 loops per platform/);
  assert.doesNotMatch(out, /loop help \[<verb>\]/);
  assert.equal(sent.length, 0, "asking for help dispatches nothing");
  const removed = await run(["help", "help"], config, sent);
  assert.equal(removed.code, 3);
  assert.match(removed.out, /refused: unknown-verb/);
  assert.equal(sent.length, 0);
});

test("TC-LH3 a bare command answers with its page, and so do -h and --help", async () => {
  const config = makeConfig();
  assert.equal((await run([], config)).code, 0);
  assert.equal((await run(["--help"], config)).code, 0);
  assert.equal((await run(["-h"], config)).code, 0);
  const removed = await run(["help"], config);
  assert.equal(removed.code, 3, "the help verb is gone");
  assert.match(removed.out, /refused: unknown-verb/);
  assert.match(removed.out, /hint: agent-relay --help/);
});

test("TC-LH4 help never touches the daemon, the state file or an unknown verb", async () => {
  const config = makeConfig();
  const sent = [];
  const bogus = await run(["help", "bogus"], config, sent);
  assert.equal(bogus.code, 3);
  assert.match(bogus.out, /refused: unknown-verb/);
  const unknown = await run(["frobnicate", "loop-slack-1"], config, sent);
  assert.equal(unknown.code, 3);
  assert.match(unknown.out, /refused: unknown-verb/);
  assert.equal(sent.length, 0);
});

test("TC-LH5 the page and the dispatch table hold the same verbs, each with an example", () => {
  const helpVerbs = LOOP_VERBS.map((entry) => entry.verb);
  assert.deepEqual([...LOOP_ACTIONS].sort(), helpVerbs.sort());
  assert.equal(helpVerbs.includes("help"), false, "help is a flag, not a verb");
  const page = loopHelp();
  assert.match(page, /^usage:$/m);
  for (const verb of helpVerbs) assert.ok(page.includes(`loop ${verb}`), `${verb} is on the page`);
  assert.equal(page.split("example:").length - 1, helpVerbs.length, "one example per action");
});


test("TC-LH9 the prompt section points at the shipped loop doc and says whether local rules exist", async () => {
  const config = makeConfig();
  const env = process.env.AGENT_RELAY_CONFIG_DIR;
  process.env.AGENT_RELAY_CONFIG_DIR = config.configDir;
  try {
    const absent = await run(["--help"], config);
    const doc = absent.out.match(/how to write a loop: (\S+)/)?.[1];
    assert.ok(doc, "the page names the doc");
    assert.ok(existsSync(doc), `the doc ships with the package: ${doc}`);
    assert.match(doc, /docs\/loop-prompts\.md$/);
    assert.match(absent.out, /local rules: \S+\/prompts\/loops\/README\.md \(absent\)/);
    mkdirSync(join(config.configDir, "prompts", "loops"), { recursive: true });
    writeFileSync(join(config.configDir, "prompts", "loops", "README.md"), "local rules\n");
    const present = await run(["--help"], config);
    assert.match(present.out, /local rules: \S+\/prompts\/loops\/README\.md \(present, read it too\)/);
  } finally {
    if (env === undefined) delete process.env.AGENT_RELAY_CONFIG_DIR;
    else process.env.AGENT_RELAY_CONFIG_DIR = env;
  }
});

test("TC-LH10 every path on the page is the real config dir, and --all is gone", async () => {
  const config = makeConfig();
  const env = process.env.AGENT_RELAY_CONFIG_DIR;
  process.env.AGENT_RELAY_CONFIG_DIR = config.configDir;
  try {
    const { out } = await run(["--help"], config);
    assert.doesNotMatch(out, /~\/\.config\/agent-relay|<configDir>/);
    assert.ok(out.includes(`the prompt is ${config.configDir}/prompts/loops/<id>/prompt.md`));
    assert.ok(out.includes(`mkdir -p ${config.configDir}/prompts/loops/intake-slack`));
    assert.ok(out.includes(`local rules: ${config.configDir}/prompts/loops/README.md`));
    assert.doesNotMatch(out, /loop list \[--all\]|--all keeps/);
  } finally {
    if (env === undefined) delete process.env.AGENT_RELAY_CONFIG_DIR;
    else process.env.AGENT_RELAY_CONFIG_DIR = env;
  }
});
