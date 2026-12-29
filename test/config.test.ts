import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createConfig, groupChannel, normalizeConfig } from "../src/infra/config/config.ts";

function configDirWith(body) {
  const dir = join(mkdtempSync(join(tmpdir(), "relay-config-")), "agent-relay");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (body !== undefined)
    writeFileSync(
      join(dir, "config.json"),
      typeof body === "string" ? body : JSON.stringify(body),
      { mode: 0o600 },
    );
  return dir;
}

const config = createConfig({ env: { HOME: "/home/tester" } });

const base = {
  bots: [{ name: "pi", appToken: "xapp-1", botToken: "xoxb-1", botUser: "UBOT" }],
  groups: [{ name: "system", channel: "C0SYSTEM1" }],
};

test("the built-in prompts directory is the one that ships with the sources", () => {
  for (const file of [
    "message.md",
    "developer-identity.md",
    "developer-delivery.md",
    "developer-conversation.md",
    "developer-notice.md",
    "developer-loop-delivery.md",
    "relay-loop.md",
    "scheduled.md",
  ]) {
    assert.equal(existsSync(join(config.promptsDir, file)), true, file);
  }
  for (const file of ["messages/restart.md"]) {
    assert.equal(existsSync(join(config.promptsDir, file)), true, file);
  }
});

test("config paths default under ~/.config/agent-relay and stay overridable", () => {
  const defaultDir = join("/home/tester", ".config", "agent-relay");
  assert.equal(config.configDir, defaultDir);
  assert.equal(config.stateDb(), join(defaultDir, "relay-slack.db"));
  assert.equal(config.commandDir(), join(defaultDir, "relay-slack.cmd"));
  const customDir = join("/srv", "relay");
  const custom = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: customDir } });
  assert.equal(custom.stateDb(), join(customDir, "relay-slack.db"));
});

test("TC-CFG18 config home falls back to USERPROFILE when HOME is empty", () => {
  const windows = createConfig({ env: { HOME: "", USERPROFILE: "C:\\Users\\alice" } });
  assert.equal(windows.home, "C:\\Users\\alice");
  assert.equal(windows.configDir, join("C:\\Users\\alice", ".config", "agent-relay"));
  const explicit = createConfig({ env: { HOME: "/home/alice", USERPROFILE: "C:\\Users\\other" } });
  assert.equal(explicit.home, "/home/alice");
});

test("TC-CFG9 bots are an array with name, icon, agent and credentials", () => {
  const { bots, groups, problems } = normalizeConfig({
    bots: [
      { name: "pi", icon: ":pi:", appToken: "xapp-1", botToken: "xoxb-1", botUser: "UBOT" },
      {
        name: "grok",
        appToken: "xapp-2",
        botToken: "xoxb-2",
        botUser: "UGROK",
        agent: "/opt/grok/bin/grok",
      },
    ],
    groups: [{ name: "system", channel: "C0SYSTEM1" }],
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(bots.pi, {
    name: "pi",
    appToken: "xapp-1",
    botToken: "xoxb-1",
    botUser: "UBOT",
    agent: "pi",
    icon: "pi",
  });
  assert.equal(bots.grok.agent, "/opt/grok/bin/grok");
  assert.equal("icon" in bots.grok, false);
  assert.deepEqual(groups, [{ name: "system", channel: "C0SYSTEM1" }]);
  assert.deepEqual(Object.keys(bots), ["pi", "grok"]);
});

test("TC-CFG10 unknown keys and old config shapes are refused", () => {
  const cases = [
    [{ slack: { bots: [] } }, /config\.slack: unknown key/],
    [{ relay: { timeZone: "Asia/Shanghai" } }, /config\.relay: unknown key/],
    [{ allowedUser: "U1" }, /config\.allowedUser: unknown key/],
    [{ defaultGroup: "system" }, /config\.defaultGroup: unknown key/],
    [{ listen: { deny: [] } }, /config\.listen: unknown key/],
    [
      { ...base, bots: [{ ...base.bots[0], worker: { bin: "pi" } }] },
      /bots\.pi\.worker: unknown key/,
    ],
    [{ ...base, bots: [{ ...base.bots[0], emoji: "pi" }] }, /bots\.pi\.emoji: unknown key/],
    [{ ...base, bots: [{ ...base.bots[0], image: "pi" }] }, /bots\.pi\.image: unknown key/],
  ];
  for (const [input, pattern] of cases) {
    const { problems } = normalizeConfig(input);
    assert.ok(
      problems.some((problem) => pattern.test(problem)),
      JSON.stringify(input) + " => " + problems.join("; "),
    );
  }
});

test("TC-CFG11 bad bot and group entries are refused with their path", () => {
  const cases = [
    [{ ...base, bots: {} }, /bots: expected an array/],
    [{ ...base, bots: [] }, /at least one bot required/],
    [{ ...base, bots: [{ ...base.bots[0], name: "Bad Id" }] }, /invalid bot name/],
    [{ ...base, bots: [base.bots[0], base.bots[0]] }, /duplicate bot name/],
    [{ ...base, bots: [{ ...base.bots[0], appToken: "" }] }, /bots\.pi\.appToken: required/],
    [{ ...base, bots: [{ ...base.bots[0], botToken: 1 }] }, /bots\.pi\.botToken: required/],
    [{ ...base, bots: [{ ...base.bots[0], botUser: "" }] }, /bots\.pi\.botUser: required/],
    [
      { ...base, bots: [{ ...base.bots[0], agent: "  " }] },
      /bots\.pi\.agent: expected a non-empty string/,
    ],
    [{ ...base, bots: [{ ...base.bots[0], icon: 42 }] }, /bots\.pi\.icon: expected a string/],
    [{ ...base, groups: {} }, /groups: expected an array/],
    [{ ...base, groups: [] }, /at least one group required/],
    [{ ...base, groups: [{ name: "System", channel: "C0SYSTEM1" }] }, /invalid group name/],
    [
      { ...base, groups: [{ name: "system", channel: "nope" }] },
      /groups\.system\.channel: not a channel id/,
    ],
    [
      { ...base, groups: [{ name: "system", channel: "C0SYSTEM1", extra: 1 }] },
      /groups\.system\.extra: unknown key/,
    ],
    [{ ...base, groups: [base.groups[0], base.groups[0]] }, /duplicate group name/],
  ];
  for (const [input, pattern] of cases) {
    const { problems } = normalizeConfig(input);
    assert.ok(
      problems.some((problem) => pattern.test(problem)),
      JSON.stringify(input) + " => " + problems.join("; "),
    );
  }
});

test("TC-CFG12 groupChannel: the first group is the default, named groups match, unknown falls back", () => {
  const cfg = {
    groups: [
      { name: "system", channel: "C0SYSTEM1" },
      { name: "loop", channel: "C0LOOP1" },
    ],
  };
  assert.deepEqual(groupChannel(cfg, ""), { channel: "C0SYSTEM1", group: "system" });
  assert.deepEqual(groupChannel(cfg, "loop"), { channel: "C0LOOP1", group: "loop" });
  assert.deepEqual(groupChannel(cfg, "hours"), {
    channel: "C0SYSTEM1",
    group: "system",
    unmapped: "hours",
  });
  assert.deepEqual(groupChannel(cfg, "Bad Group"), { refused: "bad-group" });
  assert.deepEqual(groupChannel(cfg, "system"), { channel: "C0SYSTEM1", group: "system" });
});

test("TC-CFG13 a missing or broken config.json is reported, not guessed at", () => {
  const empty = createConfig({
    env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: configDirWith() },
  });
  assert.match(empty.configProblem, /missing-config/);
  assert.equal(empty.config, null);
  const broken = createConfig({
    env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: configDirWith("{oops") },
  });
  assert.match(broken.configProblem, /bad-config/);
});

test("TC-CFG14 a valid config resolves bots and groups; bad schema is a configProblem", () => {
  const dir = configDirWith(base);
  const custom = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: dir } });
  assert.equal(custom.configProblem, null);
  assert.equal(custom.bots.pi.agent, "pi");
  assert.equal(custom.groups[0].channel, "C0SYSTEM1");
  assert.equal(custom.configFile, join(dir, "config.json"));

  const old = configDirWith({
    slack: { bots: { pi: { appToken: "x", botToken: "y", botUser: "U" } } },
  });
  const stale = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: old } });
  assert.match(stale.configProblem, /^bad-config: config\.slack: unknown key/);
});

test("TC-CFG17 the shipped live-shaped config resolves cleanly", () => {
  const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "live-config.json");
  const live = JSON.parse(readFileSync(fixture, "utf8"));
  const dir = configDirWith(live);
  const loaded = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: dir } });
  assert.equal(loaded.configProblem, null);
  assert.equal(Object.keys(loaded.bots).length, 4);
  assert.equal(loaded.groups.length, 2);
  assert.equal(loaded.bots.pi.icon, "pi");
});

test("TC-CFG19 autoUpgrade is an optional boolean that defaults to on", () => {
  const load = (body) =>
    createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: configDirWith(body) } });
  assert.equal(load(base).autoUpgrade, true);
  assert.equal(load({ ...base, autoUpgrade: true }).autoUpgrade, true);
  const off = load({ ...base, autoUpgrade: false });
  assert.equal(off.configProblem, null);
  assert.equal(off.autoUpgrade, false);
  for (const value of ["false", 0, null]) {
    assert.match(
      load({ ...base, autoUpgrade: value }).configProblem,
      /config\.autoUpgrade: expected a boolean/,
    );
  }
});

test("TC-CFG20 workdir is an optional absolute or ~/ path that defaults to ~/code", () => {
  const home = join(tmpdir(), "relay-home");
  const load = (body, env = {}) =>
    createConfig({ env: { HOME: home, AGENT_RELAY_CONFIG_DIR: configDirWith(body), ...env } });
  assert.equal(load(base).cwd, join(home, "code"));
  const absolute = join(tmpdir(), "relay-work");
  const set = load({ ...base, workdir: absolute });
  assert.equal(set.configProblem, null);
  assert.equal(set.cwd, absolute);
  assert.equal(load({ ...base, workdir: "~/projects/app" }).cwd, join(home, "projects", "app"));
  assert.equal(load({ ...base, workdir: "~" }).cwd, home);
  assert.equal(load(base, { AGENT_RELAY_WORKDIR: absolute }).cwd, join(home, "code"));
  for (const value of ["", "  ", "projects", "~other/app", 1, null, true]) {
    assert.match(
      load({ ...base, workdir: value }).configProblem,
      /config\.workdir: expected an absolute or ~\/ path/,
      String(value),
    );
  }
});
