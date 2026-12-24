import { spawn } from "node:child_process";

/**
 * Run one supervisor command and resolve `{code, stdout, stderr}`. Nothing throws: a
 * supervisor that is missing or refuses is a fact the adapter reports, not a crash the
 * CLI has to catch. `spawn` is injectable so a test never touches a real systemctl.
 */
export function runCommand(args: any, { spawn: spawnFn = spawn }: any = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(args[0], args.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error: any) {
      resolve({ code: 127, stdout: "", stderr: String(error?.message ?? error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: any) => (stdout += chunk));
    child.stderr?.on("data", (chunk: any) => (stderr += chunk));
    child.on("error", (error: any) => resolve({ code: 127, stdout, stderr: String(error?.message ?? error) }));
    child.on("close", (code: any) => resolve({ code: code ?? 0, stdout, stderr }));
  });
}