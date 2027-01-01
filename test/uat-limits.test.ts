import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  UAT_LIMITS_ENV,
  formatUatLimits,
  parseUatLimits,
  uatCoreDeps,
} from "../src/infra/config/uat-limits.ts";
import { workerEnvWithShim } from "../src/adapters/workers/relay-bin.ts";
import { serve } from "../src/serve.ts";

function makeConfig() {
  const dir = mkdtempSync(join(tmpdir(), "relay-uat-limits-"));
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
  };
}

function coreStub() {
  return {
    pruneLogs: () => {},
    drainCommands: async () => {},
    checkRestart: async () => {},
    startDueJobs: async () => {},
    startDueDeliveries: async () => {},
    startDueLoops: async () => {},
    recover: async () => {},
    onReady: async () => {},
    checkStall: async () => {},
    checkLoopHealth: async () => {},
  };
}

test("TC-UL1 parses named millisecond overrides and formats them back", () => {
  const limits = parseUatLimits("workerIdleMs=120000, reloadIdleMs=60000,stallMs=30000");
  assert.deepEqual(limits, { workerIdleMs: 120000, reloadIdleMs: 60000, stallMs: 30000 });
  assert.equal(formatUatLimits(limits), "workerIdleMs=120000,reloadIdleMs=60000,stallMs=30000");
});

test("TC-UL2 rejects unknown keys, malformed items and non-positive values", () => {
  assert.throws(() => parseUatLimits("nope=1"), /unknown key nope/);
  assert.throws(() => parseUatLimits("workerIdleMs"), /expected key=ms/);
  assert.throws(() => parseUatLimits("workerIdleMs=0"), /positive integer/);
  assert.throws(() => parseUatLimits("workerIdleMs=-5"), /positive integer/);
  assert.throws(() => parseUatLimits("workerIdleMs=1.5"), /positive integer/);
  assert.throws(() => parseUatLimits("workerIdleMs=100,"), /empty item/);
});

test("TC-UL3 unset or empty overrides change nothing", () => {
  assert.deepEqual(parseUatLimits(undefined), {});
  assert.deepEqual(parseUatLimits(""), {});
  assert.deepEqual(parseUatLimits("   "), {});
  assert.deepEqual(uatCoreDeps({}), {});
});

test("TC-UL4 overrides map onto createCore dependency fields", () => {
  const deps = uatCoreDeps({
    workerIdleMs: 120000,
    reloadIdleMs: 60000,
    syntheticSettleMs: 5000,
    syntheticToolMaxMs: 10000,
    stallMs: 30000,
    toolStallMs: 40000,
    stallCheckMs: 2000,
    firstFrameMs: 90000,
    loopNoticeMs: 70000,
    loopRenoticeMs: 80000,
    loopParkMs: 900000,
    loopThrottleMs: 65000,
    threadRetentionMs: 86400000,
    restartWaitMs: 1000,
    restartSettleMs: 200,
    deliveryRetryMs: 300,
  });
  assert.deepEqual(deps, {
    workerIdleMs: 120000,
    reloadIdleMs: 60000,
    syntheticSettleMs: 5000,
    threadRetentionMs: 86400000,
    loopThrottleMs: 65000,
    deliveryRetryMs: 300,
    timings: {
      stallMs: 30000,
      toolStallMs: 40000,
      checkMs: 2000,
      firstFrameMs: 90000,
      syntheticToolMaxMs: 10000,
      loopNoticeMs: 70000,
      loopRenoticeMs: 80000,
      loopParkMs: 900000,
    },
    restart: { waitMs: 1000, settleMs: 200 },
  });
});

test("TC-UL5 serve passes overrides to the core, logs them and shortens the tick", async () => {
  const config = makeConfig();
  const logs = [];
  const intervals = [];
  let ready = null;
  let received = null;
  const core = coreStub();
  await serve(config, {
    log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
    env: { [UAT_LIMITS_ENV]: "workerIdleMs=120000,reloadIdleMs=60000,stallMs=30000,tickMs=2000" },
    on: () => {},
    exit: () => {},
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return { unref() {} };
    },
    acquireLock: () => ({ release() {} }),
    createPlatform: () => ({
      start: async ({ onReady }) => {
        ready = onReady;
        onReady();
      },
    }),
    createCore: ({ deps }) => {
      received = deps;
      return core;
    },
  });
  assert.ok(received, "createCore receives the mapped deps");
  assert.equal(received.workerIdleMs, 120000);
  assert.equal(received.reloadIdleMs, 60000);
  assert.deepEqual(received.timings, { stallMs: 30000 });
  assert.ok(
    logs.some((line) => /uat-limits active/.test(line)),
    "active overrides are logged",
  );
  ready?.();
  assert.deepEqual(
    intervals.map((entry) => entry.ms),
    [86_400_000, 2000],
    "the tick interval follows tickMs",
  );
});

test("TC-UL6 serve without overrides passes none and keeps the default tick", async () => {
  const config = makeConfig();
  const logs = [];
  const intervals = [];
  let ready = null;
  let received = null;
  await serve(config, {
    log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
    env: {},
    on: () => {},
    exit: () => {},
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return { unref() {} };
    },
    acquireLock: () => ({ release() {} }),
    createPlatform: () => ({
      start: async ({ onReady }) => {
        ready = onReady;
        onReady();
      },
    }),
    createCore: ({ deps }) => {
      received = deps;
      return coreStub();
    },
  });
  assert.equal(received.workerIdleMs, undefined);
  assert.equal(received.reloadIdleMs, undefined);
  assert.equal(received.timings, undefined);
  assert.equal(
    logs.some((line) => /uat-limits/.test(line)),
    false,
  );
  ready?.();
  assert.deepEqual(
    intervals.map((entry) => entry.ms),
    [86_400_000, 15_000],
  );
});

test("TC-UL7 serve refuses a bad override before taking the lock or starting", async () => {
  const config = makeConfig();
  const logs = [];
  const exits = [];
  let locked = false;
  let started = false;
  await serve(config, {
    log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
    env: { [UAT_LIMITS_ENV]: "bogus=1" },
    on: () => {},
    exit: (code) => exits.push(code),
    acquireLock: () => {
      locked = true;
      return { release() {} };
    },
    createPlatform: () => ({
      start: async () => {
        started = true;
      },
    }),
    createCore: () => coreStub(),
  });
  assert.deepEqual(exits, [1]);
  assert.equal(locked, false);
  assert.equal(started, false);
  assert.match(logs.join(""), /uat-limits bad AGENT_RELAY_UAT_LIMITS: unknown key bogus/);
});

test("TC-UL8 worker environments strip the UAT override and turn identity variables", () => {
  const env = workerEnvWithShim("/tmp/relay-config", {
    PATH: "/usr/bin",
    [UAT_LIMITS_ENV]: "workerIdleMs=1000",
    AGENT_RELAY_BOT: "pi",
    AGENT_RELAY_CONVERSATION_ID: "42",
    AGENT_RELAY_PLATFORM: "slack",
  });
  assert.equal(env[UAT_LIMITS_ENV], undefined);
  assert.equal(env.AGENT_RELAY_BOT, undefined);
  assert.equal(env.AGENT_RELAY_CONVERSATION_ID, undefined);
  assert.equal(env.AGENT_RELAY_PLATFORM, undefined);
  assert.equal(env.AGENT_RELAY_CONFIG_DIR, "/tmp/relay-config");
});
