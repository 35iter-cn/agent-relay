import { createOpencodeServerManager } from "./opencode-server.ts";

/** `bin + cwd + bot` → one server. A daemon may run several bots on one binary. */
const managers = new Map<string, any>();

function managerKey({ bin, cwd, env = {} }: { bin: string; cwd?: string; env?: Record<string, string> }): string {
  return [bin, cwd ?? "", env.AGENT_RELAY_BOT ?? ""].join("\u0000");
}

export function getOpencodeServerManager(opts: Record<string, any> = {}) {
  const key = managerKey(opts as { bin: string; cwd?: string; env?: Record<string, string> });
  let manager = managers.get(key);
  if (!manager) {
    manager = createOpencodeServerManager(opts);
    managers.set(key, manager);
  }
  return manager;
}

/** Test/daemon-shutdown hook: stop every server this process started. */
export async function resetOpencodeServerManagers() {
  const live = [...managers.values()];
  managers.clear();
  await Promise.all(live.map((manager) => manager.close().catch(() => {})));
}

