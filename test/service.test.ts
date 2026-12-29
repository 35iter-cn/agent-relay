import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { serviceFor } from "../src/adapters/service/index.ts";
import {
  systemdUnit,
  systemdAdapter,
  loginShellCommand,
  UNIT_NAME,
} from "../src/adapters/service/systemd.ts";
import { launchdPlist, launchdAdapter, LABEL } from "../src/adapters/service/launchd.ts";
import {
  taskXml,
  taskXmlBytes,
  taskSchedulerAdapter,
  wrapperScript,
  TASK_NAME,
  WRAPPER_NAME,
} from "../src/adapters/service/task-scheduler.ts";
import { handleServiceCommand } from "../src/adapters/cli/commands/service.ts";
import { makeCliIo } from "./fixtures/cli-io.ts";

const EXEC = "/opt/bun/bin/bun";
const CLI = "/pkg/agent-relay/src/cli/index.mjs";

function configFor(dir) {
  return { home: dir, configDir: dir, cwd: dir };
}

async function invoke(handler, argv, config, deps = {}) {
  const cli = makeCliIo();
  await handler(argv, config, { ...deps, io: cli.io });
  return { code: cli.code(), out: cli.out.join(""), err: cli.err.join("") };
}

// ── generators: the artifacts AC-11 asserts verbatim, no supervisor required ──

test("TC-SVC1 the systemd unit carries [bun, index.mjs, serve] and no Environment=", () => {
  const unit = systemdUnit({ execPath: EXEC, cliPath: CLI });
  assert.equal(
    unit,
    [
      "[Unit]",
      "Description=agent-relay",
      "StartLimitIntervalSec=0",
      "",
      "[Service]",
      "Type=simple",
      "Restart=always",
      "RestartSec=5",
      "TimeoutStopSec=10",
      `ExecStart=${EXEC} ${CLI} serve`,
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
  );
  assert.match(unit, /Restart=always/, "exit 75 must be pulled back up");
  assert.doesNotMatch(unit, /Environment=/, "the trigger carries no config and no environment");
  assert.doesNotMatch(unit, /%p|%i/, "the unit is not a template");
});

test("TC-SVC1b a usable login shell wraps ExecStart, so workers get the PATH the shell configures", () => {
  const unit = systemdUnit({ execPath: EXEC, cliPath: CLI, shell: "/usr/bin/fish" });
  assert.match(
    unit,
    /^ExecStart=\/usr\/bin\/fish -lc 'exec \/opt\/bun\/bin\/bun \/pkg\/agent-relay\/src\/cli\/index.mjs serve'$/m,
  );
  assert.doesNotMatch(
    unit,
    /Environment=/,
    "the shell is the only thing carrying the user's environment",
  );

  const bash = systemdUnit({ execPath: EXEC, cliPath: CLI, shell: "/bin/bash" });
  assert.match(bash, /^ExecStart=\/bin\/bash -lc 'exec /m);

  assert.equal(
    loginShellCommand({ execPath: EXEC, cliPath: CLI, shell: "/usr/bin/nu" }),
    null,
    "an unknown shell is not a login shell",
  );
  assert.equal(
    loginShellCommand({ execPath: EXEC, cliPath: CLI, shell: "fish" }),
    null,
    "a relative shell is not trusted",
  );
  assert.equal(
    loginShellCommand({ execPath: "/opt/my bun/bin/bun", cliPath: CLI, shell: "/bin/bash" }),
    null,
    "the command is one quoted argument: whitespace falls back to the direct form",
  );
  assert.match(
    systemdUnit({ execPath: EXEC, cliPath: CLI, shell: "/usr/bin/nu" }),
    new RegExp(`^ExecStart=${EXEC} ${CLI} serve$`, "m"),
  );
});

test("TC-SVC2 the LaunchAgent plist keeps the job alive and throttles restarts", () => {
  const plist = launchdPlist({ execPath: EXEC, cliPath: CLI });
  assert.equal(
    plist,
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "\t<key>Label</key>",
      `\t<string>${LABEL}</string>`,
      "\t<key>ProgramArguments</key>",
      "\t<array>",
      `\t\t<string>${EXEC}</string>`,
      `\t\t<string>${CLI}</string>`,
      "\t\t<string>serve</string>",
      "\t</array>",
      "\t<key>RunAtLoad</key>",
      "\t<true/>",
      "\t<key>KeepAlive</key>",
      "\t<true/>",
      "\t<key>ThrottleInterval</key>",
      "\t<integer>5</integer>",
      "</dict>",
      "</plist>",
      "",
    ].join("\n"),
  );
});

test("TC-SVC3 the task XML binds a logon trigger to the current user at least privilege", () => {
  const xml = taskXml({
    wrapperPath: "C:\\cfg\\agent-relay-task.cmd",
    comspec: "C:\\Windows\\System32\\cmd.exe",
    user: "DOMAIN\\hao",
  });
  assert.equal(
    xml,
    [
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      "  <Triggers>",
      "    <LogonTrigger>",
      "      <UserId>DOMAIN\\hao</UserId>",
      "    </LogonTrigger>",
      "  </Triggers>",
      "  <Principals>",
      "    <Principal>",
      "      <LogonType>InteractiveToken</LogonType>",
      "      <RunLevel>LeastPrivilege</RunLevel>",
      "    </Principal>",
      "  </Principals>",
      "  <Settings>",
      "    <RestartOnFailure>",
      "      <Interval>PT1M</Interval>",
      "      <Count>999</Count>",
      "    </RestartOnFailure>",
      "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
      "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
      "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      "    <StartWhenAvailable>true</StartWhenAvailable>",
      "  </Settings>",
      "  <Actions>",
      "    <Exec>",
      "      <Command>C:\\Windows\\System32\\cmd.exe</Command>",
      '      <Arguments>/d /c "C:\\cfg\\agent-relay-task.cmd"</Arguments>',
      "    </Exec>",
      "  </Actions>",
      "</Task>",
      "",
    ].join("\n"),
  );
});

test("TC-SVC3b the boot task XML uses an AtStartup S4U principal bound to the resolved user", () => {
  const xml = taskXml({
    wrapperPath: "C:\\cfg\\agent-relay-task.cmd",
    user: "MACBOOK\\alice",
    boot: true,
  });
  assert.match(xml, /<BootTrigger>\s*<Enabled>true<\/Enabled>\s*<\/BootTrigger>/);
  assert.match(
    xml,
    /<Principal id="Author">\s*<UserId>MACBOOK\\alice<\/UserId>\s*<LogonType>S4U<\/LogonType>\s*<RunLevel>LeastPrivilege<\/RunLevel>\s*<\/Principal>/,
  );
  assert.doesNotMatch(xml, /<LogonTrigger>/);
  assert.doesNotMatch(xml, /InteractiveToken/);
  assert.doesNotMatch(xml, /WORKSTATION-01|\\bob\b/);
});

test("TC-SVC4 the task XML is written UTF-16LE behind a BOM, as its declaration promises", () => {
  const bytes = taskXmlBytes(
    taskXml({ wrapperPath: "C:\\cfg\\agent-relay-task.cmd", user: "hao" }),
  );
  assert.equal(bytes[0], 0xff);
  assert.equal(bytes[1], 0xfe);
  assert.equal(
    bytes.subarray(2).toString("utf16le"),
    taskXml({ wrapperPath: "C:\\cfg\\agent-relay-task.cmd", user: "hao" }),
  );
});

// ── serviceFor picks the adapter by platform ──

test("TC-SVC5 serviceFor picks one adapter per platform and none elsewhere", () => {
  const config = configFor("/tmp");
  assert.equal(serviceFor(config, { platform: "linux" }).kind, "systemd");
  assert.equal(serviceFor(config, { platform: "darwin" }).kind, "launchd");
  assert.equal(serviceFor(config, { platform: "win32" }).kind, "task-scheduler");
  assert.equal(serviceFor(config, { platform: "freebsd" }).kind, "none");
});

// ── systemd install: the refusal branches AC-10 and the no-supervisor case ──

function systemdHarness(overrides = {}) {
  const written = new Map();
  const calls = [];
  const deps = {
    home: "/home/x",
    unitDir: join("/home/x", ".config", "systemd", "user"),
    selfCommand: () => [EXEC, CLI],
    hasSystemd: () => true,
    exists: (p) => written.has(p),
    read: (p) => written.get(p) ?? "",
    write: (p, content) => written.set(p, content),
    mkdir: () => {},
    readdir: () => [],
    remove: (p) => written.delete(p),
    run: async (args) => {
      calls.push(args.join(" "));
      return { code: 0, stdout: "", stderr: "" };
    },
    ...overrides,
  };
  return { deps, written, calls, adapter: systemdAdapter(configFor("/home/x"), deps) };
}

test("TC-SVC6 install writes the unit, reloads and enables it", async () => {
  const { deps, written, calls, adapter } = systemdHarness();
  const result = await adapter.install();
  assert.equal(result.ok, true);
  const unitPath = join(deps.unitDir, UNIT_NAME);
  assert.match(written.get(unitPath), new RegExp(`ExecStart=${EXEC} ${CLI} serve`));
  assert.ok(calls.includes("systemctl --user daemon-reload"));
  assert.ok(calls.includes(`systemctl --user enable ${UNIT_NAME}`));
});

test("TC-SVC6b install and status report a legacy template instance still enabled", async () => {
  const legacyReaddir = (dir) =>
    dir.endsWith("default.target.wants")
      ? ["agent-relay@slack.service"]
      : ["agent-relay@slack.service", "other.service"];
  const install = await systemdHarness({ readdir: legacyReaddir }).adapter.install();
  assert.equal(install.ok, true);
  assert.deepEqual(install.legacy, ["agent-relay@slack.service"]);

  const { deps, adapter } = systemdHarness({
    exists: (p) => p.endsWith(UNIT_NAME),
    readdir: legacyReaddir,
  });
  const status = await adapter.status();
  assert.equal(status.installed, true);
  assert.deepEqual(
    status.legacy,
    ["agent-relay@slack.service"],
    "the legacy unit is named by status, never silently ignored",
  );
  assert.equal(deps.unitDir, join("/home/x", ".config", "systemd", "user"));
});

test("TC-SVC6c install uses $SHELL when it names a shell that exists, and reports it", async () => {
  const { deps, written, adapter } = systemdHarness({
    env: { SHELL: "/usr/bin/fish" },
    exists: (p) => p === "/usr/bin/fish" || written.has(p),
  });
  const result = await adapter.install();
  assert.equal(result.ok, true);
  assert.equal(result.shell, "/usr/bin/fish");
  assert.match(
    written.get(join(deps.unitDir, UNIT_NAME)),
    /^ExecStart=\/usr\/bin\/fish -lc 'exec /m,
  );

  const missing = await systemdHarness({
    env: { SHELL: "/usr/bin/fish" },
    exists: () => false,
  }).adapter.install();
  assert.equal(missing.shell, null, "a $SHELL that is not on disk is not written into the unit");
});

test("TC-SVC7 install refuses when a drop-in already overrides ExecStart, and names it", async () => {
  const { adapter } = systemdHarness({
    readdir: () => ["override.conf"],
    read: (p) => (p.endsWith("override.conf") ? "[Service]\nExecStart=/somewhere/else\n" : ""),
  });
  const result = await adapter.install();
  assert.equal(result.ok, false);
  assert.equal(result.error, "drop-in");
  assert.match(result.path, /override\.conf$/);
});

test("TC-SVC8 install refuses no-supervisor where systemd is not the init system", async () => {
  const { adapter } = systemdHarness({ hasSystemd: () => false });
  const result = await adapter.install();
  assert.deepEqual(result, { ok: false, error: "no-supervisor" });
});

test("TC-SVC9 install copies an existing unit aside before replacing it", async () => {
  const { deps, written, adapter } = systemdHarness();
  const unitPath = join(deps.unitDir, UNIT_NAME);
  written.set(unitPath, "old unit");
  const result = await adapter.install();
  assert.equal(result.ok, true);
  assert.equal(written.get(`${unitPath}.bak`), "old unit");
  assert.match(written.get(unitPath), /ExecStart=/);
});

// ── the service command: install / uninstall / status through the CLI ──

test("TC-SVC10 service install, uninstall and status report the adapter's result", async () => {
  const fake = {
    kind: "fake",
    install: async () => ({ ok: true }),
    uninstall: async () => ({ ok: true }),
    status: async () => ({ kind: "fake", installed: true, active: true }),
  };
  const config = configFor("/tmp");
  const install = await invoke(handleServiceCommand, ["install"], config, { service: fake });
  assert.equal(install.code, 0);
  assert.match(install.out, /installed \(fake\)/);
  const uninstall = await invoke(handleServiceCommand, ["uninstall"], config, { service: fake });
  assert.equal(uninstall.code, 0);
  assert.match(uninstall.out, /uninstalled \(fake\)/);
  const status = await invoke(handleServiceCommand, ["status"], config, { service: fake });
  assert.equal(status.code, 0);
  assert.match(status.out, /service: fake, installed, active/);
});

test("TC-SVC10b service install names a legacy template instance the adapter found", async () => {
  const config = configFor("/tmp");
  const legacy = await invoke(handleServiceCommand, ["install"], config, {
    service: {
      kind: "systemd",
      install: async () => ({ ok: true, legacy: ["agent-relay@slack.service"] }),
      status: async () => ({ kind: "systemd", installed: false, active: false }),
      uninstall: async () => ({ ok: true }),
    },
  });
  assert.equal(legacy.code, 0);
  assert.match(
    legacy.out,
    /installed \(systemd\)\nlegacy unit still enabled: agent-relay@slack\.service — retire it with `systemctl --user disable --now agent-relay@slack\.service`/,
  );

  const clean = await invoke(handleServiceCommand, ["install"], config, {
    service: {
      kind: "systemd",
      install: async () => ({ ok: true, legacy: [] }),
      status: async () => ({ kind: "systemd", installed: false, active: false }),
      uninstall: async () => ({ ok: true }),
    },
  });
  assert.equal(clean.out, "installed (systemd)\n");

  const wrapped = await invoke(handleServiceCommand, ["install"], config, {
    service: {
      kind: "systemd",
      install: async () => ({ ok: true, legacy: [], shell: "/usr/bin/fish" }),
      status: async () => ({ kind: "systemd", installed: false, active: false }),
      uninstall: async () => ({ ok: true }),
    },
  });
  assert.equal(wrapped.out, "installed (systemd) — through /usr/bin/fish -lc\n");
});

test("TC-SVC11 a drop-in refusal exits 3 and prints the drop-in path; no-supervisor exits 3", async () => {
  const config = configFor("/tmp");
  const dropIn = await invoke(handleServiceCommand, ["install"], config, {
    service: {
      kind: "systemd",
      install: async () => ({
        ok: false,
        error: "drop-in",
        path: "/x/agent-relay.service.d/override.conf",
      }),
    },
  });
  assert.equal(dropIn.code, 3);
  assert.match(
    dropIn.err,
    /refused: drop-in-overrides-execstart \/x\/agent-relay\.service\.d\/override\.conf/,
  );
  const noSupervisor = await invoke(handleServiceCommand, ["install"], config, {
    service: { kind: "systemd", install: async () => ({ ok: false, error: "no-supervisor" }) },
  });
  assert.equal(noSupervisor.code, 3);
  assert.match(noSupervisor.err, /refused: no-supervisor/);
});

test("TC-SVC12 an unknown service verb is refused, and a bare service answers with its page", async () => {
  const config = configFor("/tmp");
  const fake = {
    kind: "fake",
    install: async () => ({ ok: true }),
    uninstall: async () => ({ ok: true }),
    status: async () => ({ kind: "fake", installed: false, active: false }),
  };
  const unknown = await invoke(handleServiceCommand, ["frobnicate"], config, { service: fake });
  assert.equal(unknown.code, 3);
  assert.match(unknown.err, /refused: unknown-verb/);
  // A bare command with no default action is a question: it answers with the page, exit 0.
  const bare = await invoke(handleServiceCommand, [], config, { service: fake });
  assert.equal(bare.code, 0);
  assert.match(bare.out, /agent-relay service/);
});

// ── the adapters the other platforms get, driven only by injected runs ──

test("TC-SVC13 launchd install bootstraps the plist and uninstall boots it out", async () => {
  const calls = [];
  const written = new Map();
  const agentDir = join("/home/x", "Library", "LaunchAgents");
  const plistPath = join(agentDir, "agent-relay.plist");
  const adapter = launchdAdapter(configFor("/home/x"), {
    agentDir,
    uid: 501,
    selfCommand: () => [EXEC, CLI],
    exists: (p) => written.has(p),
    write: (p, content) => written.set(p, content),
    mkdir: () => {},
    remove: (p) => written.delete(p),
    run: async (args) => {
      calls.push(args.join(" "));
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const install = await adapter.install();
  assert.equal(install.ok, true);
  assert.ok(calls.includes(`launchctl bootstrap gui/501 ${plistPath}`));
  assert.match(written.get(plistPath), /<key>KeepAlive<\/key>/);
  const uninstall = await adapter.uninstall();
  assert.equal(uninstall.ok, true);
  assert.ok(calls.includes("launchctl bootout gui/501/agent-relay"));
});

test("TC-SVC14 the task adapter registers a logon task and writes the XML UTF-16LE", async () => {
  const calls = [];
  const written = new Map();
  const adapter = taskSchedulerAdapter(configFor("/home/x"), {
    xmlPath: "/home/x/agent-relay-task.xml",
    user: "DOMAIN\\hao",
    selfCommand: () => ["C:\\bun.exe", "C:\\pkg\\cli.mjs"],
    exists: (p) => written.has(p),
    write: (p, content) => written.set(p, content),
    mkdir: () => {},
    remove: (p) => written.delete(p),
    run: async (args) => {
      calls.push(args.join(" "));
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const install = await adapter.install();
  assert.equal(install.ok, true);
  assert.ok(
    calls.includes(`schtasks /Create /TN ${TASK_NAME} /XML /home/x/agent-relay-task.xml /F`),
  );
  const bytes = written.get("/home/x/agent-relay-task.xml");
  assert.equal(bytes[0], 0xff);
  assert.equal(bytes[1], 0xfe);
  assert.match(bytes.subarray(2).toString("utf16le"), /<LogonTrigger>/);
  const wrapper = written.get(`/home/x/${WRAPPER_NAME}`);
  assert.equal(wrapper, wrapperScript({ execPath: "C:\\bun.exe", cliPath: "C:\\pkg\\cli.mjs" }));
  assert.match(
    bytes.subarray(2).toString("utf16le"),
    new RegExp(`<Arguments>/d /c "/home/x/${WRAPPER_NAME}"</Arguments>`),
  );
});
test("TC-SVC15 a WORKGROUP ssh session names the local machine, not WORKGROUP\\user", async () => {
  const written = new Map();
  const adapter = taskSchedulerAdapter(configFor("/home/x"), {
    xmlPath: "C:/Users/bob/agent-relay-task.xml",
    env: { USERDOMAIN: "WORKGROUP", USERNAME: "bob", COMPUTERNAME: "WORKSTATION-01" },
    selfCommand: () => ["C:\\bun.exe", "C:\\pkg\\cli.mjs"],
    exists: (p) => written.has(p),
    write: (p, content) => written.set(p, content),
    mkdir: () => {},
    remove: (p) => written.delete(p),
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  await adapter.install();
  const xml = written.get("C:/Users/bob/agent-relay-task.xml").subarray(2).toString("utf16le");
  assert.match(xml, /<UserId>WORKSTATION-01\\bob<\/UserId>/);
  assert.doesNotMatch(xml, /WORKGROUP/);
});

test("TC-SVC16 Windows task status reads the localized-safe Running state", async () => {
  const calls = [];
  const adapter = taskSchedulerAdapter(configFor("/home/x"), {
    run: async (args) => {
      calls.push(args.join(" "));
      if (args[0] === "schtasks") return { code: 0, stdout: "TaskName: agent-relay", stderr: "" };
      return { code: 0, stdout: "Running\r\n", stderr: "" };
    },
  });
  const status = await adapter.status();
  assert.deepEqual(status, { kind: "task-scheduler", installed: true, active: true });
  assert.ok(calls.some((line) => line.includes("Get-ScheduledTask -TaskName 'agent-relay'")));
});

test("TC-SVC17 Windows elevated install registers a boot S4U task for the dynamically resolved user", async () => {
  const calls = [];
  const written = new Map();
  const adapter = taskSchedulerAdapter(configFor("/home/x"), {
    xmlPath: "C:/Users/alice/agent-relay-task.xml",
    env: { USERDOMAIN: "WORKGROUP", USERNAME: "alice", COMPUTERNAME: "LAPTOP-ALICE" },
    selfCommand: () => ["C:\\bun.exe", "C:\\pkg\\cli.mjs"],
    exists: (p) => written.has(p),
    write: (p, content) => written.set(p, content),
    mkdir: () => {},
    remove: (p) => written.delete(p),
    run: async (args) => {
      calls.push(args.join(" "));
      if (args[0] === "powershell") return { code: 0, stdout: "True\r\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const install = await adapter.install();
  assert.equal(install.ok, true);
  assert.equal(install.boot, true);
  assert.equal(install.user, "LAPTOP-ALICE\\alice");
  assert.match(install.startup, /boot \(S4U\) as LAPTOP-ALICE\\alice/);
  const xml = written.get("C:/Users/alice/agent-relay-task.xml").subarray(2).toString("utf16le");
  assert.match(xml, /<BootTrigger>/);
  assert.match(xml, /<LogonType>S4U<\/LogonType>/);
  assert.match(xml, /<UserId>LAPTOP-ALICE\\alice<\/UserId>/);
  assert.doesNotMatch(xml, /WORKSTATION-01|\\bob\b/);
  assert.ok(
    calls.includes(`schtasks /Create /TN ${TASK_NAME} /XML C:/Users/alice/agent-relay-task.xml /F`),
  );
});

test("TC-SVC17b Windows non-elevated install falls back to the logon task", async () => {
  const written = new Map();
  const adapter = taskSchedulerAdapter(configFor("/home/x"), {
    xmlPath: "C:/Users/alice/agent-relay-task.xml",
    env: { USERDOMAIN: "WORKGROUP", USERNAME: "alice", COMPUTERNAME: "LAPTOP-ALICE" },
    selfCommand: () => ["C:\\bun.exe", "C:\\pkg\\cli.mjs"],
    exists: (p) => written.has(p),
    write: (p, content) => written.set(p, content),
    mkdir: () => {},
    remove: (p) => written.delete(p),
    run: async (args) =>
      args[0] === "powershell"
        ? { code: 0, stdout: "False\r\n", stderr: "" }
        : { code: 0, stdout: "", stderr: "" },
  });
  const install = await adapter.install();
  assert.equal(install.ok, true);
  assert.equal(install.boot, false);
  assert.match(install.startup, /logon as LAPTOP-ALICE\\alice/);
  const xml = written.get("C:/Users/alice/agent-relay-task.xml").subarray(2).toString("utf16le");
  assert.match(xml, /<LogonTrigger>/);
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xml, /<UserId>LAPTOP-ALICE\\alice<\/UserId>/);
});

test("TC-SVC18 macOS sudo install writes a LaunchDaemon for the invoking $SUDO_USER, not root", async () => {
  const calls = [];
  const written = new Map();
  const systemPlistPath = "/Library/LaunchDaemons/agent-relay.plist";
  const adapter = launchdAdapter(configFor("/var/root"), {
    home: "/var/root",
    uid: 0,
    env: { SUDO_USER: "alice" },
    userInfo: () => ({ username: "root" }),
    systemPlistPath,
    selfCommand: () => [EXEC, CLI],
    exists: (p) => written.has(p),
    write: (p, content) => written.set(p, content),
    mkdir: () => {},
    remove: (p) => written.delete(p),
    run: async (args) => {
      calls.push(args.join(" "));
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const install = await adapter.install();
  assert.equal(install.ok, true);
  assert.equal(install.boot, true);
  assert.equal(install.user, "alice");
  assert.match(install.startup, /boot \(LaunchDaemon\) as alice/);
  assert.ok(calls.includes(`launchctl bootstrap system ${systemPlistPath}`));
  const plist = written.get(systemPlistPath);
  assert.match(plist, /<key>UserName<\/key>\n\t<string>alice<\/string>/);
  assert.doesNotMatch(plist, /<string>root<\/string>/);
  const uninstall = await adapter.uninstall();
  assert.equal(uninstall.ok, true);
  assert.ok(calls.includes("launchctl bootout system/agent-relay"));
  assert.equal(written.has(systemPlistPath), false);
});

test("TC-SVC18b macOS user install names the resolved current user and stays a LaunchAgent", async () => {
  const calls = [];
  const written = new Map();
  const agentDir = "/Users/alice/Library/LaunchAgents";
  const plistPath = join(agentDir, "agent-relay.plist");
  const adapter = launchdAdapter(configFor("/Users/alice"), {
    home: "/Users/alice",
    agentDir,
    uid: 502,
    env: {},
    userInfo: () => ({ username: "alice" }),
    systemPlistPath: "/Library/LaunchDaemons/agent-relay.plist",
    selfCommand: () => [EXEC, CLI],
    exists: (p) => written.has(p),
    write: (p, content) => written.set(p, content),
    mkdir: () => {},
    remove: (p) => written.delete(p),
    run: async (args) => {
      calls.push(args.join(" "));
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const install = await adapter.install();
  assert.equal(install.ok, true);
  assert.equal(install.boot, false);
  assert.equal(install.user, "alice");
  assert.match(install.startup, /login \(LaunchAgent\) as alice/);
  assert.ok(calls.includes(`launchctl bootstrap gui/502 ${plistPath}`));
  assert.doesNotMatch(written.get(plistPath), /<key>UserName<\/key>/);
});

test("TC-SVC19 service install reports the resolved startup trigger and user", async () => {
  const config = configFor("/tmp");
  const install = await invoke(handleServiceCommand, ["install"], config, {
    service: {
      kind: "task-scheduler",
      install: async () => ({
        ok: true,
        boot: true,
        user: "LAPTOP-ALICE\\alice",
        startup: "boot (S4U) as LAPTOP-ALICE\\alice",
      }),
    },
  });
  assert.equal(install.code, 0);
  assert.equal(
    install.out,
    "installed (task-scheduler)\nstartup: boot (S4U) as LAPTOP-ALICE\\alice\n",
  );
});

test("TC-SVC20 the task wrapper starts serve again only when the daemon exits 75", () => {
  const script = wrapperScript({ execPath: "C:\\bun\\bun.exe", cliPath: "C:\\100%\\cli.mjs" });
  assert.equal(
    script,
    [
      "@echo off",
      "chcp 65001 >nul",
      ":serve",
      '"C:\\bun\\bun.exe" "C:\\100%%\\cli.mjs" serve',
      "if %ERRORLEVEL%==75 goto serve",
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n"),
  );
});

test("TC-SVC21 Windows stop kills the wrapper's process tree before ending the task", async () => {
  const calls = [];
  const adapter = taskSchedulerAdapter(configFor("/home/x"), {
    run: async (args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const stopped = await adapter.stop();
  assert.equal(stopped.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], "powershell");
  assert.match(
    calls[0].at(-1),
    new RegExp(`CommandLine -like '\\*${WRAPPER_NAME.replace(".", "\\.")}\\*'`),
  );
  assert.match(calls[0].at(-1), /taskkill \/F \/T \/PID/);
  assert.deepEqual(calls[1], ["schtasks", "/End", "/TN", TASK_NAME]);
});

test("TC-SVC22 Windows uninstall removes the wrapper with the task XML", async () => {
  const removed = [];
  const adapter = taskSchedulerAdapter(configFor("/home/x"), {
    xmlPath: "/home/x/agent-relay-task.xml",
    wrapperPath: "/home/x/agent-relay-task.cmd",
    remove: (p) => removed.push(p),
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  assert.equal((await adapter.uninstall()).ok, true);
  assert.deepEqual(removed, ["/home/x/agent-relay-task.xml", "/home/x/agent-relay-task.cmd"]);
});

function memoryFs(calls) {
  const written = new Map();
  return {
    written,
    deps: {
      exists: (p) => written.has(p),
      read: (p) => written.get(p) ?? "",
      write: (p, content) => written.set(p, content),
      mkdir: () => {},
      remove: (p) => written.delete(p),
      run: async (args) => {
        calls.push(args.join(" "));
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  };
}

test("TC-SVC23 launchd refresh leaves a loaded trigger alone and refuses a moved entry", async () => {
  const calls = [];
  const { written, deps } = memoryFs(calls);
  const systemPlistPath = "/Library/LaunchDaemons/agent-relay.plist";
  const plist = launchdPlist({ execPath: EXEC, cliPath: CLI, user: "alice" });
  written.set(systemPlistPath, plist);
  const base = { ...deps, uid: 501, systemPlistPath };
  const same = launchdAdapter(configFor("/home/x"), { ...base, selfCommand: () => [EXEC, CLI] });
  assert.deepEqual(await same.refresh(), { ok: true, startup: "unchanged" });
  const moved = launchdAdapter(configFor("/home/x"), {
    ...base,
    selfCommand: () => [EXEC, "/pkg/agent-relay/src/main.ts"],
  });
  assert.deepEqual(await moved.refresh(), {
    ok: false,
    error: `launchd-entry-changed ${systemPlistPath}`,
  });
  assert.deepEqual(calls, []);
  assert.deepEqual([...written.entries()], [[systemPlistPath, plist]]);
  written.clear();
  assert.equal((await same.refresh()).ok, true);
  assert.ok(calls.some((line) => line.startsWith("launchctl bootstrap gui/501")));
});

test("TC-SVC24 task scheduler refresh keeps the registered task and refuses a moved entry", async () => {
  const calls = [];
  const { written, deps } = memoryFs(calls);
  const wrapperPath = "/home/x/agent-relay-task.cmd";
  const wrapper = wrapperScript({ execPath: "C:\\bun.exe", cliPath: "C:\\pkg\\main.ts" });
  written.set(wrapperPath, wrapper);
  const base = { ...deps, wrapperPath, user: "DOMAIN\\hao", elevated: false };
  const same = taskSchedulerAdapter(configFor("/home/x"), {
    ...base,
    selfCommand: () => ["C:\\bun.exe", "C:\\pkg\\main.ts"],
  });
  assert.equal((await same.refresh()).startup, "unchanged");
  const moved = taskSchedulerAdapter(configFor("/home/x"), {
    ...base,
    selfCommand: () => ["C:\\bun.exe", "C:\\pkg\\next.ts"],
  });
  assert.deepEqual(await moved.refresh(), {
    ok: false,
    error: `task-entry-changed ${wrapperPath}`,
  });
  assert.deepEqual(calls, []);
  assert.equal(written.get(wrapperPath), wrapper);
  written.clear();
  assert.equal((await same.refresh()).ok, true);
  assert.ok(calls.some((line) => line.startsWith("schtasks /Create")));
});

test("TC-SVC25 systemd install keeps the unit's login shell when SHELL is unset", async () => {
  const { deps, written, adapter } = systemdHarness({ env: {} });
  const unitPath = join(deps.unitDir, UNIT_NAME);
  written.set("/bin/bash", "");
  written.set(
    unitPath,
    systemdUnit({ execPath: EXEC, cliPath: "/old/cli.mjs", shell: "/bin/bash" }),
  );
  const result = await adapter.install();
  assert.equal(result.shell, "/bin/bash");
  assert.equal(
    written.get(unitPath),
    systemdUnit({ execPath: EXEC, cliPath: CLI, shell: "/bin/bash" }),
  );
});

test("TC-SVC26 service install --refresh uses the adapter's refresh and falls back to install", async () => {
  const calls = [];
  const fake = {
    kind: "fake",
    install: async () => (calls.push("install"), { ok: true }),
    refresh: async () => (calls.push("refresh"), { ok: true, startup: "unchanged" }),
  };
  const refreshed = await invoke(
    handleServiceCommand,
    ["install", "--refresh"],
    configFor("/tmp"),
    {
      service: fake,
    },
  );
  assert.equal(refreshed.code, 0);
  assert.match(refreshed.out, /startup: unchanged/);
  await invoke(handleServiceCommand, ["install", "--refresh"], configFor("/tmp"), {
    service: { kind: "fake", install: fake.install },
  });
  assert.deepEqual(calls, ["refresh", "install"]);
  const refused = await invoke(handleServiceCommand, ["install", "--refresh"], configFor("/tmp"), {
    service: {
      kind: "fake",
      refresh: async () => ({ ok: false, error: "launchd-entry-changed /x" }),
    },
  });
  assert.notEqual(refused.code, 0);
  assert.match(refused.err, /launchd-entry-changed/);
});
