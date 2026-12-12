import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selfCommand } from "../shared/self.mjs";
import { runCommand } from "./exec.mjs";

export const TASK_NAME = "agent-relay";

/**
 * The logon scheduled task. `LogonTrigger` is bound to the current user with
 * `InteractiveToken` + `LeastPrivilege` — a bare `/sc ONLOGON` is a machine-level trigger
 * and a non-admin registration gets `Access is denied`. `RestartOnFailure` is what pulls
 * the daemon back after it exits 75 (a plain exit 0 is not pulled up). The file is written
 * UTF-16LE + BOM to match the declaration schtasks expects.
 */
export function taskXml({ execPath, cliPath, user }) {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <Triggers>",
    "    <LogonTrigger>",
    `      <UserId>${user}</UserId>`,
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
    "    <AllowStartIfOnBatteries>true</AllowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "  </Settings>",
    "  <Actions>",
    "    <Exec>",
    `      <Command>${execPath}</Command>`,
    `      <Arguments>${cliPath} serve</Arguments>`,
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
  const domain = env.USERDOMAIN;
  const name = env.USERNAME;
  if (domain && name) return `${domain}\\${name}`;
  return name ?? "";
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
  const schtasks = (...args) => run(["schtasks", ...args]);

  return {
    kind: "task-scheduler",
    async status() {
      const res = await schtasks("/Query", "/TN", TASK_NAME);
      const installed = res.code === 0;
      return { kind: "task-scheduler", installed, active: installed && /Running/i.test(res.stdout) };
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
      mkdir(config.configDir, { recursive: true });
      write(xmlPath, taskXmlBytes(taskXml({ execPath, cliPath, user })));
      const res = await schtasks("/Create", "/TN", TASK_NAME, "/XML", xmlPath, "/F");
      return res.code === 0 ? { ok: true } : { ok: false, error: `schtasks /Create: ${res.stderr.trim() || res.code}` };
    },
    async uninstall() {
      const res = await schtasks("/Delete", "/TN", TASK_NAME, "/F");
      remove(xmlPath, { force: true });
      // /Delete on a task that was never registered is not an error worth reporting.
      return res.code === 0 || /cannot find/i.test(res.stderr) ? { ok: true } : { ok: false, error: `schtasks /Delete: ${res.stderr.trim() || res.code}` };
    },
  };
}