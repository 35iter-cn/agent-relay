import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selfCommand } from "../shared/self.mjs";
import { runCommand } from "./exec.mjs";

export const TASK_NAME = "agent-relay";

/**
 * The scheduled task. Without admin rights the only trigger a standard user may register is
 * `LogonTrigger` + `InteractiveToken` (`LeastPrivilege`) — a bare `/sc ONLOGON` is a
 * machine-level trigger and gets `Access is denied`. Elevated installation registers a
 * `BootTrigger` with the dynamically resolved user and `S4U`: Windows creates a token for
 * that user at boot without storing a password and without an interactive logon, at the
 * cost of no network credentials for remote Windows-auth resources. `RestartOnFailure`
 * pulls the daemon back after it exits 75 (a plain exit 0 is not pulled up). The file is
 * written UTF-16LE + BOM to match the declaration schtasks expects.
 */
function xmlEscape(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function taskXml({ execPath, cliPath, user, boot = false }) {
  const userXml = xmlEscape(user);
  const execXml = xmlEscape(execPath);
  const argsXml = xmlEscape(`${cliPath} serve`);
  const triggers = boot
    ? [
        "    <BootTrigger>",
        "      <Enabled>true</Enabled>",
        "    </BootTrigger>",
      ]
    : [
        "    <LogonTrigger>",
        `      <UserId>${userXml}</UserId>`,
        "    </LogonTrigger>",
      ];
  const principal = boot
    ? [
        '    <Principal id="Author">',
        `      <UserId>${userXml}</UserId>`,
        "      <LogonType>S4U</LogonType>",
        "      <RunLevel>LeastPrivilege</RunLevel>",
        "    </Principal>",
      ]
    : [
        "    <Principal>",
        "      <LogonType>InteractiveToken</LogonType>",
        "      <RunLevel>LeastPrivilege</RunLevel>",
        "    </Principal>",
      ];
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <Triggers>",
    ...triggers,
    "  </Triggers>",
    "  <Principals>",
    ...principal,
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
    `      <Command>${execXml}</Command>`,
    `      <Arguments>${argsXml}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n");
}

/** UTF-16LE with a BOM, the encoding the task XML declaration promises. */
export function taskXmlBytes(xml) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]);
}

function currentUser(env) {
  const name = env.USERNAME ?? "";
  if (!name) return "";
  const domain = env.USERDOMAIN;
  if (domain && !/^WORKGROUP$/i.test(domain)) return `${domain}\\${name}`;
  const machine = env.COMPUTERNAME;
  return machine ? `${machine}\\${name}` : name;
}

async function isElevated(run) {
  const res = await run([
    "powershell",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
  ]);
  return res.code === 0 && /^\s*true\s*$/i.test(res.stdout);
}

export function taskSchedulerAdapter(config, deps = {}) {
  const xmlPath = deps.xmlPath ?? join(config.configDir, "agent-relay-task.xml");
  const user = deps.user ?? currentUser(deps.env ?? process.env);
  const self = deps.selfCommand ?? selfCommand;
  const run = deps.run ?? runCommand;
  const exists = deps.exists ?? existsSync;
  const write = deps.write ?? writeFileSync;
  const mkdir = deps.mkdir ?? mkdirSync;
  const remove = deps.remove ?? rmSync;
  const elevated = deps.elevated;
  const schtasks = (...args) => run(["schtasks", ...args]);

  return {
    kind: "task-scheduler",
    async status() {
      const res = await schtasks("/Query", "/TN", TASK_NAME);
      const installed = res.code === 0;
      let active = false;
      if (installed) {
        const state = await run(["powershell", "-NoProfile", "-NonInteractive", "-Command", `(Get-ScheduledTask -TaskName '${TASK_NAME}').State`]);
        active = state.code === 0 && /^Running$/i.test(state.stdout.trim());
      }
      return { kind: "task-scheduler", installed, active };
    },
    async start() {
      const res = await schtasks("/Run", "/TN", TASK_NAME);
      return res.code === 0 ? { ok: true } : { ok: false, error: `schtasks /Run: ${res.stderr.trim() || res.code}` };
    },
    async stop() {
      const res = await schtasks("/End", "/TN", TASK_NAME);
      return res.code === 0 ? { ok: true } : { ok: false, error: `schtasks /End: ${res.stderr.trim() || res.code}` };
    },
    async install() {
      const [execPath, cliPath] = self();
      const admin = typeof elevated === "function" ? await elevated() : (elevated ?? (await isElevated(run)));
      mkdir(config.configDir, { recursive: true });
      write(xmlPath, taskXmlBytes(taskXml({ execPath, cliPath, user, boot: admin })));
      const res = await schtasks("/Create", "/TN", TASK_NAME, "/XML", xmlPath, "/F");
      if (res.code !== 0) return { ok: false, error: `schtasks /Create: ${res.stderr.trim() || res.code}` };
      return { ok: true, boot: Boolean(admin), user, startup: admin ? `boot (S4U) as ${user}` : `logon as ${user}` };
    },
    async uninstall() {
      const res = await schtasks("/Delete", "/TN", TASK_NAME, "/F");
      remove(xmlPath, { force: true });
      // /Delete on a task that was never registered is not an error worth reporting.
      return res.code === 0 || /cannot find/i.test(res.stderr) ? { ok: true } : { ok: false, error: `schtasks /Delete: ${res.stderr.trim() || res.code}` };
    },
  };
}