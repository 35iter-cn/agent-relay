import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoUpgrade } from "../src/application/recovery/auto-upgrade.ts";
import {
  createUpgradeHost,
  isGlobalInstall,
  runWithTimeout,
} from "../src/adapters/upgrade/github-release.ts";
import {
  compareVersions,
  parseUpgradeReason,
  upgradeTarget,
} from "../src/domain/upgrade/version.ts";
import { AUTO_UPGRADE_CHECK_MS } from "../src/application/shared/limits.ts";
import { backupStateDb } from "../src/infra/sqlite/backup.ts";
import { openStateDb } from "../src/infra/sqlite/db.ts";

const release = (tag, extra = {}) => ({ tag, prerelease: false, draft: false, ...extra });

function harness(overrides = {}) {
  const calls = [];
  const logs = [];
  const restarts = [];
  const state = {
    now: 1_000,
    installed: "0.2.0",
    latest: release("v0.3.0"),
    active: 0,
    fresh: 0,
    slot: null,
    lookups: 0,
  };
  const host = {
    runningVersion: "0.2.0",
    installedVersion: () => state.installed,
    latestRelease: async () => {
      state.lookups += 1;
      return state.latest;
    },
    supervised: async () => true,
    backupState: (from) => {
      calls.push(`backup ${from}`);
      return `/backups/relay-${from}.db`;
    },
    installRelease: async (version) => {
      calls.push(`install ${version}`);
      state.installed = version;
      return { ok: true };
    },
    refreshService: async () => {
      calls.push("service");
      return { ok: true };
    },
    ...overrides,
  };
  const upgrade = new AutoUpgrade({
    host,
    restart: {
      busyCounts: () => ({
        running: state.active,
        queued: 0,
        fresh: state.fresh,
        active: state.active,
      }),
      requestRestart: (request) => {
        calls.push("restart");
        restarts.push(request);
        return {
          request: 1,
          status: "pending",
          active: 0,
          queued: 0,
          superseded: null,
          deadlineAt: null,
        };
      },
    },
    restartRepo: { get: () => state.slot },
    now: () => state.now,
    appendLog: (record) => logs.push(record),
  });
  const failures = () => logs.filter((entry) => entry.event === "upgrade-failed");
  return { upgrade, state, calls, logs, restarts, failures };
}

test("TC-AU1 only a strictly newer official release is an upgrade target", () => {
  assert.equal(upgradeTarget("0.2.0", release("v0.3.0")), "0.3.0");
  assert.equal(upgradeTarget("0.9.0", release("v0.10.0")), "0.10.0");
  assert.equal(upgradeTarget("0.2.0-beta.20261229083034", release("v0.2.0")), "0.2.0");
  assert.equal(upgradeTarget("0.2.0-beta.20261229083034", release("v0.1.0")), null);
  assert.equal(upgradeTarget("0.2.0", release("v0.2.0")), null);
  assert.equal(upgradeTarget("0.3.0", release("v0.2.0")), null);
  assert.equal(upgradeTarget("0.2.0", release("v0.3.0", { prerelease: true })), null);
  assert.equal(upgradeTarget("0.2.0", release("v0.3.0", { draft: true })), null);
  assert.equal(upgradeTarget("0.2.0", release("v0.3.0-beta.1")), null);
  assert.equal(upgradeTarget("0.2.0", release("0.3.0")), null);
  assert.equal(upgradeTarget("", release("v0.3.0")), null);
  assert.equal(upgradeTarget("0.2.0", null), null);
  assert.ok(compareVersions("1.0.0-beta.2", "1.0.0-beta.10") < 0);
  assert.ok(compareVersions("1.0.0-beta", "1.0.0-beta.1") < 0);
  assert.equal(compareVersions("nope", "1.0.0"), null);
  assert.deepEqual(parseUpgradeReason("0.2.0 -> 0.3.0"), { from: "0.2.0", to: "0.3.0" });
  assert.equal(parseUpgradeReason("deploy"), null);
});

test("TC-AU2 an idle relay backs up, installs, refreshes the service and restarts once", async () => {
  const { upgrade, calls, restarts, logs } = harness();
  assert.equal(await upgrade.tick(), "restarting");
  assert.deepEqual(calls, ["backup 0.2.0", "install 0.3.0", "service", "restart"]);
  assert.deepEqual(restarts, [{ waitMs: 0, by: "auto-upgrade", reason: "0.2.0 -> 0.3.0" }]);
  assert.deepEqual(
    logs.map((entry) => entry.event),
    ["upgrade-available", "upgrade-start", "upgrade-restart"],
  );
  assert.equal(await upgrade.tick(), "skipped");
});

test("TC-AU3 a release found while busy is applied as soon as the relay settles", async () => {
  const { upgrade, state, calls } = harness();
  state.active = 1;
  assert.equal(await upgrade.tick(), "waiting");
  state.active = 0;
  state.fresh = 1;
  state.now += 15_000;
  assert.equal(await upgrade.tick(), "waiting");
  assert.deepEqual(calls, []);
  state.fresh = 0;
  state.now += 15_000;
  assert.equal(await upgrade.tick(), "restarting");
  assert.equal(state.lookups, 1);
});

test("TC-AU4 the release is looked up at start and then every six hours", async () => {
  const { upgrade, state } = harness();
  state.latest = release("v0.2.0");
  assert.equal(await upgrade.tick(), "current");
  state.latest = release("v0.3.0");
  state.now += AUTO_UPGRADE_CHECK_MS - 1;
  assert.equal(await upgrade.tick(), "current");
  assert.equal(state.lookups, 1);
  state.now += 1;
  assert.equal(await upgrade.tick(), "restarting");
  assert.equal(state.lookups, 2);
});

test("TC-AU5 a refused service install does not restart and is retried on the next check", async () => {
  let refuse = true;
  const h = harness({
    refreshService: async () => {
      h.calls.push("service");
      return refuse ? { ok: false, error: "drop-in-overrides-execstart /x.conf" } : { ok: true };
    },
  });
  assert.equal(await h.upgrade.tick(), "failed");
  assert.deepEqual(h.restarts, []);
  assert.equal(h.failures()[0].stage, "service");
  assert.equal(await h.upgrade.tick(), "current");
  refuse = false;
  h.state.now += AUTO_UPGRADE_CHECK_MS;
  assert.equal(await h.upgrade.tick(), "restarting");
  assert.deepEqual(h.calls, [
    "backup 0.2.0",
    "install 0.3.0",
    "service",
    "backup 0.2.0",
    "service",
    "restart",
  ]);
});

test("TC-AU6 every failed stage stops before the restart and is logged", async () => {
  const cases = [
    ["check", "current", { latestRelease: async () => Promise.reject(new Error("offline")) }],
    ["supervisor", "failed", { supervised: async () => false }],
    ["install", "failed", { installedVersion: () => "0.2.5" }],
    [
      "upgrade",
      "failed",
      {
        backupState: () => {
          throw new Error("disk full");
        },
      },
    ],
    ["install", "failed", { installRelease: async () => ({ ok: false, error: "network" }) }],
    ["install", "failed", { installRelease: async () => ({ ok: true }) }],
  ];
  for (const [stage, outcome, overrides] of cases) {
    const h = harness(overrides);
    assert.equal(await h.upgrade.tick(), outcome, stage);
    assert.deepEqual(h.restarts, [], stage);
    assert.ok(!h.calls.includes("service"), stage);
    assert.equal(h.failures()[0]?.stage, stage);
  }
});

test("TC-AU7 a pending restart request and an overlapping tick hold the upgrade back", async () => {
  const { upgrade, state, calls } = harness();
  state.slot = { status: "pending" };
  const first = upgrade.tick();
  assert.equal(await upgrade.tick(), "skipped");
  assert.equal(await first, "waiting");
  assert.deepEqual(calls, []);
  state.slot = { status: "cancelled" };
  assert.equal(await upgrade.tick(), "restarting");
});

function globalPackage(spec = "github:35iter-cn/agent-relay#v0.2.0", rootName = "global") {
  const root = join(mkdtempSync(join(tmpdir(), "relay-upgrade-")), rootName);
  const packageDir = join(root, "node_modules", "agent-relay");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ dependencies: { "agent-relay": spec } }),
  );
  const write = (version, bin = "./src/main.ts") =>
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ version, bin: { "agent-relay": bin } }),
    );
  write("0.2.0");
  return { packageDir, write };
}

function hostFor(packageDir, deps = {}) {
  return createUpgradeHost(
    { home: "/home/x", configDir: "/home/x/.config/agent-relay" },
    {
      packageDir,
      execPath: "/opt/bun",
      service: { status: async () => ({ kind: "systemd", installed: true, active: true }) },
      backupState: () => "/backup",
      ...deps,
    },
  );
}

test("TC-AU8 only a global GitHub install of agent-relay upgrades itself", () => {
  assert.equal(isGlobalInstall(globalPackage().packageDir), true);
  assert.equal(isGlobalInstall(globalPackage("file:../agent-relay").packageDir), false);
  assert.equal(
    isGlobalInstall(globalPackage("github:35iter-cn/agent-relay-fork").packageDir),
    false,
  );
  assert.equal(isGlobalInstall(globalPackage(undefined, "project").packageDir), false);
  assert.equal(isGlobalInstall("/home/x/code/agent-relay"), false);
});

test("TC-AU9 the host installs the tag and refreshes through the new package's entry", async () => {
  const { packageDir, write } = globalPackage();
  const runs = [];
  const host = hostFor(packageDir, {
    run: async (args) => {
      runs.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(await host.supervised(), true);
  assert.deepEqual(await host.installRelease("0.3.0"), { ok: true });
  write("0.3.0", "./src/next.ts");
  assert.equal(host.runningVersion, "0.2.0");
  assert.equal(host.installedVersion(), "0.3.0");
  assert.deepEqual(await host.refreshService(), { ok: true });
  assert.deepEqual(runs, [
    ["/opt/bun", "add", "-g", "github:35iter-cn/agent-relay#v0.3.0"],
    ["/opt/bun", join(packageDir, "src/next.ts"), "service", "install", "--refresh"],
  ]);
});

test("TC-AU10 the host reads the latest GitHub release and reports failures", async () => {
  const { packageDir } = globalPackage();
  const answer =
    (status, body = {}) =>
    async (url, init) => {
      assert.equal(url, "https://api.github.com/repos/35iter-cn/agent-relay/releases/latest");
      assert.equal(init.headers["user-agent"], "agent-relay");
      return { ok: status === 200, status, json: async () => body };
    };
  const found = hostFor(packageDir, {
    fetchFn: answer(200, { tag_name: "v0.3.0", prerelease: false, draft: false }),
  });
  assert.deepEqual(await found.latestRelease(), release("v0.3.0"));
  const vague = hostFor(packageDir, { fetchFn: answer(200, { tag_name: "v0.3.0" }) });
  assert.equal(upgradeTarget("0.2.0", await vague.latestRelease()), null);
  assert.equal(await hostFor(packageDir, { fetchFn: answer(404) }).latestRelease(), null);
  await assert.rejects(hostFor(packageDir, { fetchFn: answer(403) }).latestRelease(), /403/);
  const failing = hostFor(packageDir, {
    run: async () => ({ code: 2, stdout: "", stderr: "drop-in-overrides-execstart /x.conf\n" }),
    service: { status: async () => ({ kind: "systemd", installed: true, active: false }) },
  });
  assert.equal(await failing.supervised(), false);
  assert.deepEqual(await failing.refreshService(), {
    ok: false,
    error: "drop-in-overrides-execstart /x.conf",
  });
});

test("TC-AU11 a command that outlives its timeout fails", async () => {
  const ok = await runWithTimeout([process.execPath, "-e", "console.log('hi')"], 10_000);
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout.trim(), "hi");
  const slow = await runWithTimeout([process.execPath, "-e", "setTimeout(() => {}, 60000)"], 200);
  assert.notEqual(slow.code, 0);
  const missing = await runWithTimeout(["/nonexistent/relay-bin"], 1_000);
  assert.notEqual(missing.code, 0);
});

test("TC-AU12 the state backup is a private copy and only the newest three are kept", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "relay-backup-")), "backups");
  const db = openStateDb(":memory:");
  const version = db.query("PRAGMA user_version").get().user_version;
  const made = ["0.1.0", "0.2.0", "0.3.0", "0.4.0"].map((from, index) => {
    const file = backupStateDb(db, dir, from);
    const at = new Date(Date.UTC(2026, 0, index + 1));
    utimesSync(file, at, at);
    return file;
  });
  assert.deepEqual(readdirSync(dir).sort(), ["relay-0.2.0.db", "relay-0.3.0.db", "relay-0.4.0.db"]);
  if (process.platform !== "win32") assert.equal(statSync(made[3]).mode & 0o777, 0o600);
  const copy = openStateDb(made[3]);
  assert.equal(copy.query("PRAGMA user_version").get().user_version, version);
  copy.close();
  assert.equal(backupStateDb(db, dir, "0.4.0"), made[3]);
  assert.equal(readdirSync(dir).length, 3);
  db.close();
});
