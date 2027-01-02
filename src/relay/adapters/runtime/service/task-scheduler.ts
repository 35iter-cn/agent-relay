import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RESTART_EXIT_CODE } from "../../../../shared/limits.ts";
import { selfCommand } from "../../../../shared/self.ts";
import { runCommand } from "./exec.ts";
import type {
  RunCommand,
  ServiceAdapter,
  ServiceAction,
  ServiceConfig,
  ServiceDeps,
  ServiceStatus,
} from "./types.ts";

export const TASK_NAME = "agent-relay";
const DEFAULT_COMSPEC = "C:\\Windows\\System32\\cmd.exe";

export const WRAPPER_NAME = "agent-relay-task.cmd";

function batchQuote(value: unknown): string {
  return `"${String(value ?? "").replace(/%/g, "%%")}"`;
}

export function wrapperScript({
  execPath,
  cliPath,
}: {
  execPath: string;
  cliPath: string;
}): string {
  return [
    "@echo off",
    "chcp 65001 >nul",
    ":serve",
    `${batchQuote(execPath)} ${batchQuote(cliPath)} serve`,
    `if %ERRORLEVEL%==${RESTART_EXIT_CODE} goto serve`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

/**
 * The scheduled task. Without admin rights the only trigger a standard user may register is
 * `LogonTrigger` + `InteractiveToken` (`LeastPrivilege`) — a bare `/sc ONLOGON` is a
 * machine-level trigger and gets `Access is denied`. Elevated installation registers a
 * `BootTrigger` with the dynamically resolved user and `S4U`: Windows creates a token for
 * that user at boot without storing a password and without an interactive logon, at the
 * cost of no network credentials for remote Windows-auth resources. `RestartOnFailure`
 * only covers a task that fails to launch, never a process exit code, so the action runs
 * `wrapperScript`: it starts `serve` again whenever the daemon exits 75. `schtasks /End`
 * ends only the wrapper and leaves the daemon running, so `stop` kills the wrapper's whole
 * tree first. The file is written UTF-16LE + BOM to match the declaration schtasks expects.
 */
function xmlEscape(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function taskXml({
  wrapperPath,
  comspec = DEFAULT_COMSPEC,
  user,
  boot = false,
}: {
  wrapperPath: string;
  comspec?: string;
  user?: unknown;
  boot?: boolean;
}): string {
  const userXml = xmlEscape(user);
  const execXml = xmlEscape(comspec);
  const argsXml = xmlEscape(`/d /c "${wrapperPath}"`);
  const triggers = boot
    ? ["    <BootTrigger>", "      <Enabled>true</Enabled>", "    </BootTrigger>"]
    : ["    <LogonTrigger>", `      <UserId>${userXml}</UserId>`, "    </LogonTrigger>"];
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
export function taskXmlBytes(xml: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]);
}

function currentUser(env: NodeJS.ProcessEnv): string {
  const name = env.USERNAME ?? "";
  if (!name) return "";
  const domain = env.USERDOMAIN;
  if (domain && !/^WORKGROUP$/i.test(domain)) return `${domain}\\${name}`;
  const machine = env.COMPUTERNAME;
  return machine ? `${machine}\\${name}` : name;
}

async function isElevated(run: RunCommand): Promise<boolean> {
  const res = await run([
    "powershell",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
  ]);
  return res.code === 0 && /^\s*true\s*$/i.test(res.stdout);
}

export function taskSchedulerAdapter(
  config: ServiceConfig,
  deps: ServiceDeps = {},
): ServiceAdapter {
  const xmlPath = deps.xmlPath ?? join(config.configDir, "agent-relay-task.xml");
  const wrapperPath = deps.wrapperPath ?? join(config.configDir, WRAPPER_NAME);
  const env = deps.env ?? process.env;
  const user = deps.user ?? currentUser(env);
  const comspec = env.ComSpec || env.COMSPEC || DEFAULT_COMSPEC;
  const self = deps.selfCommand ?? selfCommand;
  const run = deps.run ?? runCommand;
  const write = deps.write ?? writeFileSync;
  const mkdir = deps.mkdir ?? mkdirSync;
  const remove = deps.remove ?? rmSync;
  const elevated = deps.elevated;
  const schtasks = (...args: string[]) => run(["schtasks", ...args]);

  const exists = deps.exists ?? existsSync;
  const read =
    deps.read ??
    ((file: string, encoding?: BufferEncoding) => readFileSync(file, encoding ?? "utf8"));

  const adapter: ServiceAdapter = {
    kind: "task-scheduler",
    async status(): Promise<ServiceStatus> {
      const res = await schtasks("/Query", "/TN", TASK_NAME);
      const installed = res.code === 0;
      let active = false;
      if (installed) {
        const sessionState = await run([
          "powershell",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-ScheduledTask -TaskName '${TASK_NAME}').State`,
        ]);
        active = sessionState.code === 0 && /^Running$/i.test(sessionState.stdout.trim());
      }
      return { kind: "task-scheduler", installed, active };
    },
    async start(): Promise<ServiceAction> {
      const res = await schtasks("/Run", "/TN", TASK_NAME);
      return res.code === 0
        ? { ok: true }
        : { ok: false, error: `schtasks /Run: ${res.stderr.trim() || res.code}` };
    },
    async stop(): Promise<ServiceAction> {
      await run([
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like '*${WRAPPER_NAME}*' } | ForEach-Object { taskkill /F /T /PID $_.ProcessId }`,
      ]);
      const res = await schtasks("/End", "/TN", TASK_NAME);
      return res.code === 0
        ? { ok: true }
        : { ok: false, error: `schtasks /End: ${res.stderr.trim() || res.code}` };
    },
    async install(): Promise<ServiceAction> {
      const [execPath, cliPath] = self();
      const admin =
        typeof elevated === "function" ? await elevated() : (elevated ?? (await isElevated(run)));
      mkdir(config.configDir, { recursive: true });
      write(wrapperPath, wrapperScript({ execPath, cliPath }));
      write(xmlPath, taskXmlBytes(taskXml({ wrapperPath, comspec, user, boot: admin })));
      const res = await schtasks("/Create", "/TN", TASK_NAME, "/XML", xmlPath, "/F");
      if (res.code !== 0)
        return { ok: false, error: `schtasks /Create: ${res.stderr.trim() || res.code}` };
      return {
        ok: true,
        boot: Boolean(admin),
        user,
        startup: admin ? `boot (S4U) as ${user}` : `logon as ${user}`,
      };
    },
    async refresh(): Promise<ServiceAction> {
      if (!exists(wrapperPath)) return adapter.install();
      const [execPath, cliPath] = self();
      if (read(wrapperPath, "utf8") !== wrapperScript({ execPath, cliPath }))
        return { ok: false, error: `task-entry-changed ${wrapperPath}` };
      return { ok: true, user, startup: "unchanged" };
    },
    async uninstall(): Promise<ServiceAction> {
      const res = await schtasks("/Delete", "/TN", TASK_NAME, "/F");
      remove(xmlPath, { force: true });
      remove(wrapperPath, { force: true });
      // /Delete on a task that was never registered is not an error worth reporting.
      return res.code === 0 || /cannot find/i.test(res.stderr)
        ? { ok: true }
        : { ok: false, error: `schtasks /Delete: ${res.stderr.trim() || res.code}` };
    },
  };
  return adapter;
}
