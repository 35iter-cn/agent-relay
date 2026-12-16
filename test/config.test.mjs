import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { DEFAULTS, createConfig, normalizeSlackSection, resolveOptions, slackBot } from "../src/config.mjs";
import { timeZone } from "../src/shared/time.mjs";
import { migrateRelayConfig } from "../scripts/migrate-config.mjs";

function configDirWith(body) {
  const dir = join(mkdtempSync(join(tmpdir(), "relay-config-")), "agent-relay");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (body !== undefined) writeFileSync(join(dir, "config.json"), typeof body === "string" ? body : JSON.stringify(body), { mode: 0o600 });
  return dir;
}

const config = createConfig({ env: { HOME: "/home/tester" } });

test("the built-in prompts directory is the one that ships with the sources", () => {
  for (const file of [
    "message.md",
    "developer-identity.md",
    "developer-delivery.md",
    "developer-conversation.md",
    "developer-notice.md",
    "developer-loop-delivery.md",
    "relay-loop.md",
    "relay-task.md",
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
  assert.equal(config.stateFile(), join(defaultDir, "relay-slack.json"));
  assert.equal(config.commandDir(), join(defaultDir, "relay-slack.cmd"));
  const customDir = join("/srv", "relay");
  const custom = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: customDir } });
  assert.equal(custom.stateFile(), join(customDir, "relay-slack.json"));
});

test("TC-CFG9 the worker binary is per bot; relay.worker.bin is retired", () => {
  const dir = configDirWith({
    slack: { bots: { pi: { appToken: "xapp", botToken: "xoxb", botUser: "U", worker: { bin: "/opt/pi/bin/pi" } } } },
  });
  const custom = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: dir } });
  assert.equal(custom.configProblem, null);
  assert.equal(slackBot(custom.slack, "pi").worker.bin, "/opt/pi/bin/pi");
  const ignored = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: dir, AGENT_RELAY_WORKER_BIN: "/usr/bin/other" } });
  assert.equal(ignored.configProblem, null);
  const retired = resolveOptions({ worker: { bin: "pi" } });
  assert.equal(retired.problems.length, 1);
  assert.match(retired.problems[0], /^relay\.worker\.bin: 已移除/);
});

test("TC-CFG10 an empty relay section resolves to the shipped defaults", () => {
  const { options, problems } = resolveOptions({});
  assert.deepEqual(problems, []);
  assert.deepEqual(options, DEFAULTS);
  assert.deepEqual(DEFAULTS.relay, { timeZone: "" });
});

test("TC-CFG11 a configured key overrides only itself", () => {
  const { options, problems } = resolveOptions({ timeZone: "Asia/Shanghai" });
  assert.deepEqual(problems, []);
  assert.equal(options.relay.timeZone, "Asia/Shanghai");
});

test("TC-CFG12 bad values, unknown keys and removed keys are refused with their key", () => {
  const cases = [
    [{ timeZone: 9 }, "relay.timeZone"],
    [{ timeZone: "Not/AZone" }, "relay.timeZone"],
    [{ restart: { unit: "agent-relay@%p" } }, "relay.restart.unit"],
    [{ turn: { roundMax: 1 } }, "relay.turn.roundMax"],
    [{ worker: { mode: "print" } }, "relay.worker.mode"],
    [{ worker: { steer: true } }, "relay.worker.steer"],
    [{ turn: { timeoutMs: 1 } }, "relay.turn.timeoutMs"],
    [{ stall: { actionMs: 1 } }, "relay.stall.actionMs"],
    [{ stall: { silenceMs: 1_000 } }, "relay.stall.silenceMs"],
    [{ queue: { depth: 1 } }, "relay.queue.depth"],
    [{ budget: { keyWindowMaxMs: 1 } }, "relay.budget.keyWindowMaxMs"],
    [{ constructor: 1 }, "relay.constructor"],
  ];
  for (const [section, key] of cases) {
    const { problems } = resolveOptions(section);
    assert.equal(problems.length, 1, JSON.stringify(section));
    assert.match(problems[0], new RegExp(key.replaceAll(".", "\\.")), JSON.stringify(section));
  }
});

test("TC-CFG16 a config that still sets opencode.transport is reported as removed, never honoured", () => {
  for (const value of ["http", "acp"]) {
    const { problems } = resolveOptions({ opencode: { transport: value } });
    assert.equal(problems.length, 1, value);
    assert.match(problems[0], /^relay\.opencode\.transport: 已移除（opencode acp 回退已移除，只剩 HTTP\/SSE）/, value);
  }
});

test("TC-CFG18 the live config shape still starts: the deployed file resolves with no configProblem", { skip: !existsSync(join(homedir(), ".config/agent-relay/config.json")) }, () => {
  const live = createConfig({ env: { HOME: homedir() } });
  assert.equal(live.configProblem, null);
  assert.ok(live.slack && typeof live.slack === "object", "the slack section resolves whole");
  assert.ok(live.slack.bots && Object.keys(live.slack.bots).length > 0, "the deployed bots table resolves");
  assert.equal(live.stateFile(), join(homedir(), ".config/agent-relay/relay-slack.json"));
});

test("TC-CFG13 a missing or broken config.json is reported, not guessed at", () => {  const empty = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: configDirWith() } });
  assert.match(empty.configProblem, /missing-config/);
  assert.equal(empty.config, null);
  const broken = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: configDirWith("{oops") } });
  assert.match(broken.configProblem, /bad-config/);
});

test("TC-CFG19 relay.restart.unit is retired: the reason names the generated unit, not a config edit", () => {
  const { problems } = resolveOptions({ restart: { unit: "agent-relay@%p" } });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^relay\.restart\.unit: 已移除/);
  assert.match(problems[0], /service install/);
  assert.match(problems[0], /migrate-config\.mjs/);
  assert.match(problems[0], /bun \S*migrate-config\.mjs/, "the command is a path that works from any cwd");
});

test("TC-CFG14 platform sections are read whole, credentials included", () => {
  const dir = configDirWith({ slack: { botToken: "xoxb-1", groups: { system: "C1" }, defaultGroup: "system" } });
  const custom = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: dir } });
  assert.equal(custom.slack.botToken, "xoxb-1");
  assert.equal(custom.configFile, join(dir, "config.json"));
});

test("sessions live under the agent's session root for the working directory", () => {
});

test("TC-CFG11 relay.timeZone reaches the process, and an empty value means the machine zone", () => {
  const dir = configDirWith({ relay: { timeZone: "Europe/Berlin" } });
  createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: dir } });
  assert.equal(timeZone(), "Europe/Berlin");
  const plain = configDirWith({});
  createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: plain } });
  assert.equal(timeZone(), new Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test("TC-CFG12 a zone name Intl does not know is refused like any other bad key", () => {
  const { options, problems } = resolveOptions({ timeZone: "Asia/Shanghia" });
  assert.equal(options, DEFAULTS);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /relay\.timeZone: expected "" or an IANA zone name/);
  const ok = resolveOptions({ timeZone: "Asia/Tokyo" });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.options.relay.timeZone, "Asia/Tokyo");
  assert.deepEqual(resolveOptions({ timeZone: 9 }).problems.length, 1);
});

test("TC-MB1 flat slack tokens migrate to bots.pi with one warning", () => {
  const { bots, problems, warnings, migratedFromFlat } = normalizeSlackSection({
    appToken: "xapp-1",
    botToken: "xoxb-1",
    botUser: "U-BOT",
    allowedUser: "U-1",
  });
  assert.deepEqual(problems, []);
  assert.equal(migratedFromFlat, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /bots\.pi/);
  assert.deepEqual(bots.pi, {
    appToken: "xapp-1",
    botToken: "xoxb-1",
    botUser: "U-BOT",
    worker: { bin: "pi" },
  });
  assert.equal(slackBot({ bots }, "pi").botUser, "U-BOT");
});

test("TC-MB2 slack.bots entries validate tokens and worker.bin", () => {
  const ok = normalizeSlackSection({
    bots: {
      pi: { appToken: "xapp-p", botToken: "xoxb-p", botUser: "U-P", worker: { bin: "pi" } },
      grok: { appToken: "xapp-g", botToken: "xoxb-g", botUser: "U-G", worker: { bin: "grok" } },
    },
  });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.migratedFromFlat, false);
  assert.equal(ok.bots.grok.worker.bin, "grok");
  assert.equal("emoji" in ok.bots.pi, false);

  const withEmoji = normalizeSlackSection({
    bots: {
      pi: { appToken: "x", botToken: "y", botUser: "U", emoji: ":pi:" },
      grok: { appToken: "x", botToken: "y", botUser: "U", emoji: "grok" },
    },
  });
  assert.equal(withEmoji.bots.pi.emoji, "pi");
  assert.equal(withEmoji.bots.grok.emoji, "grok");

  const badEmoji = normalizeSlackSection({ bots: { pi: { appToken: "x", botToken: "y", botUser: "U", emoji: 42 } } });
  assert.ok(badEmoji.problems.some((p) => /bots\.pi\.emoji/.test(p)));

  const badId = normalizeSlackSection({ bots: { "Bad Id": { appToken: "x", botToken: "y", botUser: "U" } } });
  assert.ok(badId.problems.some((p) => /invalid bot id/.test(p)));
  const missing = normalizeSlackSection({ bots: { pi: { appToken: "x" } } });
  assert.ok(missing.problems.some((p) => /botToken/.test(p)));
  assert.ok(missing.problems.some((p) => /botUser/.test(p)));
});

function liveLeaves(value, prefix = "", out = {}) {
  for (const [key, child] of Object.entries(value ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === "object" && !Array.isArray(child)) liveLeaves(child, path, out);
    else out[path] = child;
  }
  return out;
}

test("TC-CFG17 a live-shaped config fails with the command, then starts clean after migration", () => {
  const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "live-config.json");
  const live = JSON.parse(readFileSync(fixture, "utf8"));
  assert.equal(Object.keys(liveLeaves(live)).length, 30, "the fixture keeps today's 30 leaf keys");

  const dir = configDirWith(live);
  const before = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: dir } });
  assert.match(before.configProblem, /^bad-config: relay\.pool\.enabled: 已移除/);
  assert.match(before.configProblem, /migrate-config\.mjs/);
  assert.doesNotMatch(before.configProblem, /未定义的键/);

  const migrated = migrateRelayConfig(join(dir, "config.json"));
  assert.deepEqual(migrated.removed.sort(), ["relay.pool.enabled", "relay.restart.waitMs"]);

  const after = createConfig({ env: { HOME: "/home/tester", AGENT_RELAY_CONFIG_DIR: dir } });
  assert.equal(after.configProblem, null);
  assert.deepEqual(after.options.relay, DEFAULTS.relay);
});
