#!/usr/bin/env bun
// The restart the daemon asks for runs as a separate process, so this suite keeps the
// OS boundary stubbed (a `systemctl` shim on PATH) and everything else real: the CLI
// binary, the state file, the exit codes and the lines a caller sees.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const HERE = new URL(".", import.meta.url).pathname;
const CLI = join(HERE, "..", "..", "src", "cli.mjs");
const dir = mkdtempSync(join(tmpdir(), "relay-restart-e2e-"));
const configDir = join(dir, ".config/agent-relay");
const binDir = join(dir, "bin");
for (const path of [configDir, binDir]) mkdirSync(path, { recursive: true });

// A systemctl that pretends the unit restarts: it bumps a pid file on `restart` and
// answers `show ... MainPID --value` from it. `RELAY_E2E_STUCK=1` keeps the pid fixed,
// which is what a unit that never came back looks like.
const systemctlShim = `#!/usr/bin/env bash
set -euo pipefail
[ "\${1:-}" = "--user" ] && shift
unit="\${2:-}"
echo "$unit $*" >> "${dir}/systemctl.log"
case "$1" in
  is-active) echo active ;;
  stop) ;;
  start|restart)
    if [ "\${RELAY_E2E_STUCK:-0}" = "1" ]; then exit 0; fi
    current="$(cat "${dir}/pid" 2>/dev/null || echo 7000)"
    echo "$((current + 1))" > "${dir}/pid"
    ;;
  show) cat "${dir}/pid" 2>/dev/null || echo 7000 ;;
  *) echo "" ;;
esac
`;
const cwd = join(dir, "code");
mkdirSync(cwd, { recursive: true });
writeFileSync(join(configDir, "config.json"), `${JSON.stringify({ relay: { workdir: cwd } })}\n`);

// The one conversation the backfill has to adopt: its pi session file is named after the
// id relay passed, and the state entry has no handle yet.
const slug = cwd.replace(/^\//, "").replace(/[/\\:]/g, "-");
const piDir = join(dir, ".pi/agent/sessions", `--${slug}--`);
mkdirSync(piDir, { recursive: true });
const piFile = join(piDir, "2026-01-01T00-00-00_th-1.jsonl");
writeFileSync(piFile, `${JSON.stringify({ type: "session", version: 3, id: "th-1", cwd })}\n`);
const statePath = join(configDir, "relay-slack.json");
writeFileSync(statePath, `${JSON.stringify({ convs: { "th-1": { session: "th-1", rootText: "" } } })}\n`);
writeFileSync(join(binDir, "systemctl"), systemctlShim);
chmodSync(join(binDir, "systemctl"), 0o755);
writeFileSync(join(dir, "pid"), "7000");

const env = { ...process.env, HOME: dir, PATH: `${binDir}:${process.env.PATH ?? ""}`, AGENT_RELAY_CONFIG_DIR: configDir };

function run(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...env, ...extraEnv } });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(String(chunk)));
    child.stderr.on("data", (chunk) => err.push(String(chunk)));
    child.on("exit", (code) => resolve({ code, out: out.join(""), err: err.join("") }));
  });
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  if (ok) console.log(`PASS ${name}`);
  else console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
}

// E-1 a healthy unit: the executor reports the pid it replaced and the one it found
const healthy = await run(["restart", "--execute", "--unit", "agent-relay@e2e", "--request", "7"]);
check("E-1 the executor reports the restart with both pids", healthy.code === 0 && /restart ok \(request 7, pid 7000 -> 7001\)/.test(healthy.out), `code=${healthy.code} out=${healthy.out.trim()} err=${healthy.err.trim()}`);
const shimLog = existsSync(join(dir, "systemctl.log")) ? readFileSync(join(dir, "systemctl.log"), "utf8") : "";
check("E-2 the executor drove the configured unit", /stop agent-relay@e2e/.test(shimLog) && /start agent-relay@e2e/.test(shimLog) && shimLog.indexOf("stop agent-relay@e2e") < shimLog.indexOf("start agent-relay@e2e"), shimLog.trim());
const adopted = JSON.parse(readFileSync(statePath, "utf8")).convs["th-1"] ?? {};
check("E-2b the restart adopted the pi session handle between stop and start", adopted.harnessSessionFile === piFile && adopted.harnessSessionId === "th-1", JSON.stringify(adopted));

// E-3 a unit that never comes back with a new pid is a failure, never a silent success
const stuck = await run(["restart", "--execute", "--unit", "agent-relay@e2e", "--request", "8"], { RELAY_E2E_STUCK: "1" });
check("E-3 an unchanged MainPID exits 1", stuck.code === 1 && /restart failed \(request 8\)/.test(stuck.err), `code=${stuck.code} err=${stuck.err.trim()}`);

// E-4 status asks the daemon: the CLI writes a command file, a real core drains it and
// answers with the slot it holds, and the CLI prints that answer — one line.
writeFileSync(
  statePath,
  `${JSON.stringify({
    jobs: {},
    restart: { seq: 7, status: "pending", requestedAt: new Date(Date.now() - 3 * 60_000).toISOString(), deadlineAt: new Date(Date.now() + 57 * 60_000).toISOString() },
  })}\n`,
);
const { createCore } = await import("../../src/runtime/core.mjs");
const { adapterSurface } = await import("../fixtures/adapter-surface.mjs");
const promptsDir = join(HERE, "..", "..", "src", "prompts");
const coreConfig = {
  home: dir,
  cwd,
  configDir,
  logDir: join(dir, "logs"),
  promptsDir,
  userPromptsDir: join(configDir, "prompts"),
  uploadsDir: join(configDir, "uploads"),
  loopHistoryDir: join(configDir, "loops"),
  cli: "agent-relay",
  stateFile: () => statePath,
  commandDir: () => join(configDir, "relay-slack.cmd"),
};
const core = createCore({
  adapter: {
    ...adapterSurface(),
    name: "slack",
    allowedUser: null,
    chunkLimit: 3500,
    timeoutMs: 1_000,
    maxWorkers: 1,
    queueDepth: 1,
    worker: "pi",
    piBin: "/bin/true",
    replyRules: "",
    sessionFor: (key) => key,
    reply: async () => ({ messageId: "m" }),
    postNotice: async () => ({ messageId: "m" }),
  },
  config: coreConfig,
  deps: { log: () => {} },
});
const ticking = setInterval(() => core.drainCommands().catch(() => {}), 10);
const status = await run(["restart", "status"]);
clearInterval(ticking);
check("E-4 status prints the slot the daemon answered", status.code === 0 && /slack: request 7 pending, 3 min waited, deadline /.test(status.out), `code=${status.code} out=${status.out.trim()} err=${status.err.trim()}`);
check("E-4b status prints exactly one line", status.out.trim().split("\n").length === 1, status.out.trim());
const noDaemon = await run(["restart", "status"]);
check("E-4c with no daemon answer status says so instead of reading an old slot", noDaemon.code === 1 && /daemon not running; no restart to report/.test(noDaemon.out), `code=${noDaemon.code} out=${noDaemon.out.trim()}`);

// E-6 no daemon and no active unit: nothing is queued, nothing is restarted, and the
// caller is told instead of getting one opaque error
const before = existsSync(join(dir, "systemctl.log")) ? readFileSync(join(dir, "systemctl.log"), "utf8") : "";
writeFileSync(join(binDir, "systemctl"), `#!/usr/bin/env bash\necho "$*" >> "${dir}/skip.log"\necho inactive\n`);
chmodSync(join(binDir, "systemctl"), 0o755);
const stranded = await run(["restart"]);
const after = existsSync(join(dir, "skip.log")) ? readFileSync(join(dir, "skip.log"), "utf8") : "";
check("E-6 a stopped relay is skipped", stranded.code === 1 && /slack: daemon not running; unit not active, skipped/.test(stranded.out) && stranded.out.trim().split("\n").length === 1, `code=${stranded.code} out=${stranded.out.trim()}`);
check("E-7 nothing is restarted when no unit is active", !/ restart /.test(after) && before === before, after.trim());

const failed = results.filter((item) => !item.ok);
console.log(`\n${failed.length ? `${failed.length} failed:` : "all restart checks passed"}${failed.length ? `\n${failed.map((item) => `  ${item.name} — ${item.detail}`).join("\n")}` : ""}`);
if (failed.length) process.exit(1);
try {
  execFileSync("rm", ["-rf", dir]);
} catch {}
