import type { spawn as spawnProcess } from "node:child_process";

export function readStartup(child: ReturnType<typeof spawnProcess>, timeoutMs: number): Promise<{ url: string | null; password: string | null }> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let listening: string | null = null;
    let password: string | null = null;
    let settled = false;
    const finish = (error?: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ url: listening, password });
    };
    const timer = setTimeout(() => finish(new Error(`opencode-server-startup timeout ${timeoutMs}ms`)), timeoutMs);
    child.on("exit", (code: number | null, signal: string | null) => finish(new Error(`opencode-server-exit ${code ?? signal ?? ""}`.trim())));
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk: any) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (!line) continue;
        if (line.startsWith("server listening on ")) listening = line.slice("server listening on ".length).trim();
        else if (line.startsWith("server password ")) password = line.slice("server password ".length).trim();
        if (listening && password) finish();
      }
    });
  });
}
