#!/usr/bin/env bun
/**
 * 一次性回填：把 pi 的会话句柄（id + 文件路径）写进 `state.convs`，让升级后的第一轮
 * 就是 warm，不必靠「扫目录」判断会话是否存在。
 *
 * 两个调用者：
 * - `agent-relay restart --execute`：在 unit 停掉、daemon 还没起来的那几秒里跑（daemon
 *   是 state 的唯一写入者，所以只能在这个窗口写）。
 * - 人：`--dry-run` 只读，daemon 跑着也可以；真跑必须 daemon 停着。
 *
 * pi 的会话文件名是 `<启动时间>_<id>.jsonl`，后缀就是 `--session-id` 传进去的 id
 * （relay 传的是会话 key）。首行是 `{"type":"session","id":…}`，只用来核对。
 */
import { copyFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { userInfo } from "node:os";
import { writeJsonAtomic } from "../src/shared/json.mjs";
import { PLATFORMS } from "../src/platforms/contract.mjs";

const argv = process.argv.slice(2);
function flag(name, fallback = "") {
  const at = argv.indexOf(name);
  return at >= 0 ? String(argv[at + 1] ?? "") : fallback;
}
const dryRun = argv.includes("--dry-run");
const force = argv.includes("--force");

/** Same convention the removed `sessionsDirFor` used: one directory per worker cwd. */
export function sessionsDirFor(cwd, home) {
  const slug = resolve(cwd).replace(/^\//, "").replace(/[/\\:]/g, "-");
  return join(home, ".pi/agent/sessions", `--${slug}--`);
}

/** `<timestamp>_<id>.jsonl` → the id pi was told to use. */
export function idOfFile(name) {
  if (!name.endsWith(".jsonl")) return null;
  const cut = name.indexOf("_");
  return cut > 0 ? name.slice(cut + 1, -".jsonl".length) : null;
}

/** The file says what its id is; a mismatch means the name is not ours to trust. */
export function headerId(file) {
  try {
    const line = readFileSync(file, "utf8").split("\n", 1)[0] ?? "";
    return JSON.parse(line)?.id ?? null;
  } catch {
    return null;
  }
}

function daemonAlive(configDir, platform) {
  const file = join(configDir, `serve-${platform}.pid`);
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, "utf8").trim());
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

export function backfill({ state, sessionsDir, dryRun: dry = false }) {
  const convs = state.convs ?? {};
  const byId = new Map();
  for (const name of readdirSync(sessionsDir)) {
    const id = idOfFile(name);
    if (id) byId.set(id, join(sessionsDir, name));
  }
  const filled = [];
  const already = [];
  const unmatched = [];
  for (const [key, entry] of Object.entries(convs)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.harnessSessionId || entry.harnessSessionFile) {
      already.push(key);
      continue;
    }
    const session = String(entry.session ?? "");
    const file = byId.get(session);
    if (!file || headerId(file) !== session) {
      unmatched.push(key);
      continue;
    }
    filled.push(key);
    if (!dry) {
      entry.harnessSessionId = session;
      entry.harnessSessionFile = file;
    }
  }
  return { filled, already, unmatched };
}

function main() {
  const home = flag("--home") || userInfo().homedir;
  const platform = flag("--platform") || PLATFORMS[0];
  const configDir = flag("--config-dir") || join(home, ".config/agent-relay");
  const stateFile = join(configDir, `relay-${platform}.json`);
  if (!existsSync(stateFile)) {
    process.stderr.write(`no state file: ${stateFile}\n`);
    process.exitCode = 1;
    return;
  }
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  const config = existsSync(join(configDir, "config.json")) ? JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")) : {};
  const cwd = flag("--cwd") || config?.relay?.workdir || join(home, "code");
  const sessionsDir = flag("--sessions-dir") || sessionsDirFor(cwd, home);

  // 唯一的守卫是「daemon 还在写 state」。停下来的 daemon 会把最后一个 job 留在 running，
  // 那不影响回填（本脚本只动 convs），所以不拿 INFLIGHT 拦。
  const pid = daemonAlive(configDir, platform);
  if (!dryRun && !force && pid) {
    process.stderr.write(`refused: daemon alive (pid ${pid}); stop the unit first, or pass --force\n`);
    process.exitCode = 3;
    return;
  }
  if (!existsSync(sessionsDir)) {
    process.stderr.write(`refused: no sessions directory ${sessionsDir}\n`);
    process.exitCode = 1;
    return;
  }

  const outcome = backfill({ state, sessionsDir, dryRun });
  if (!dryRun && outcome.filled.length) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13);
    copyFileSync(stateFile, `${stateFile}.bak-pre-backfill-${stamp}`);
    writeJsonAtomic(stateFile, state);
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    dryRun,
    platform,
    sessionsDir,
    filled: outcome.filled.length,
    already: outcome.already.length,
    unmatched: outcome.unmatched.length,
    sample: outcome.filled.slice(0, 3),
  })}\n`);
}

if (import.meta.main) main();
