import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { UpgradeHost, UpgradeStep } from "../../application/ports/upgrade-host.ts";
import { AUTO_UPGRADE_FETCH_MS, AUTO_UPGRADE_INSTALL_MS } from "../../../shared/limits.ts";
import type { ReleaseInfo } from "../../domain/upgrades/version.ts";
import { errorMessage } from "../../../shared/errors.ts";
import { serviceFor } from "./service/index.ts";
import type { CommandResult, RunCommand, ServiceAdapter, ServiceConfig } from "./service/types.ts";

const REPO = "35iter-cn/agent-relay";
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;

export type ReleaseFetch = (
  url: string,
  init: RequestInit,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface PackageManifest {
  name?: string;
  version?: string;
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
}

interface ReleasePayload {
  tag_name?: unknown;
  prerelease?: unknown;
  draft?: unknown;
}

export function isGlobalInstall(packageDir: string): boolean {
  const modules = dirname(packageDir);
  if (basename(packageDir) !== "agent-relay" || basename(modules) !== "node_modules") return false;
  const root = dirname(modules);
  const custom = process.env.BUN_INSTALL_GLOBAL_DIR;
  if (basename(root) !== "global" && !(custom && resolve(custom) === root)) return false;
  const spec = readManifest(root).dependencies?.["agent-relay"] ?? "";
  return spec === `github:${REPO}` || spec.startsWith(`github:${REPO}#`);
}

function readManifest(packageDir: string): PackageManifest {
  try {
    return JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as PackageManifest;
  } catch {
    return {};
  }
}

export function runWithTimeout(args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(args[0], args.slice(1), {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ code: 127, stdout: "", stderr: errorMessage(error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    const done = (result: CommandResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ code: 124, stdout, stderr: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: unknown) => (stdout += String(chunk)));
    child.stderr?.on("data", (chunk: unknown) => (stderr += String(chunk)));
    child.on("error", (error: unknown) => done({ code: 127, stdout, stderr: errorMessage(error) }));
    child.on("close", (code: number | null) => done({ code: code ?? 1, stdout, stderr }));
  });
}

function stepOf(result: CommandResult): UpgradeStep {
  if (result.code === 0) return { ok: true };
  const detail = (result.stderr || result.stdout).trim().split("\n").slice(0, 3).join(" ");
  return { ok: false, error: detail || `exit ${result.code}` };
}

export interface UpgradeHostDeps {
  packageDir: string;
  execPath?: string;
  fetchFn?: ReleaseFetch;
  run?: RunCommand;
  service?: ServiceAdapter;
  backupState: (from: string) => string;
}

export function createUpgradeHost(config: ServiceConfig, deps: UpgradeHostDeps): UpgradeHost {
  const execPath = deps.execPath ?? process.execPath;
  const fetchFn: ReleaseFetch = deps.fetchFn ?? ((url, init) => fetch(url, init));
  const run: RunCommand = deps.run ?? ((args) => runWithTimeout(args, AUTO_UPGRADE_INSTALL_MS));
  const service = deps.service ?? serviceFor(config);
  const runningVersion = String(readManifest(deps.packageDir).version ?? "");

  return {
    enabled: true,
    runningVersion,
    installedVersion: () => String(readManifest(deps.packageDir).version ?? ""),
    async latestRelease(): Promise<ReleaseInfo | null> {
      const res = await fetchFn(LATEST_URL, {
        headers: { accept: "application/vnd.github+json", "user-agent": "agent-relay" },
        signal: AbortSignal.timeout(AUTO_UPGRADE_FETCH_MS),
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`release lookup answered ${res.status}`);
      const body = (await res.json()) as ReleasePayload;
      return {
        tag: String(body.tag_name ?? ""),
        prerelease: body.prerelease !== false,
        draft: body.draft !== false,
      };
    },
    async supervised() {
      const status = await service.status();
      return status.installed && status.active;
    },
    backupState: deps.backupState,
    async installRelease(version: string) {
      return stepOf(await run([execPath, "add", "-g", `github:${REPO}#v${version}`]));
    },
    async refreshService() {
      const manifest = readManifest(deps.packageDir);
      const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.["agent-relay"];
      if (!bin) return { ok: false, error: "installed package names no agent-relay entry" };
      return stepOf(
        await run([execPath, resolve(deps.packageDir, bin), "service", "install", "--refresh"]),
      );
    },
  };
}
