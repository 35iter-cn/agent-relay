import { createOpencodeServerManager } from "./opencode-server.ts";
import type { OpencodeManagerApi } from "./opencode-api.ts";
import type { WorkerFactoryOptions } from "../../application/contracts/runtime.ts";

/** `bin + cwd + bot` → one server. A daemon may run several bots on one binary. */
const managers = new Map<string, OpencodeManagerApi>();

function managerKey({
  bin,
  cwd,
  env = {},
}: {
  bin: string;
  cwd?: string;
  env?: Record<string, string>;
}): string {
  return [bin, cwd ?? "", env.AGENT_RELAY_BOT ?? ""].join("\u0000");
}

export function getOpencodeServerManager(opts: WorkerFactoryOptions = {}): OpencodeManagerApi {
  const key = managerKey({ bin: opts.bin ?? "opencode", cwd: opts.cwd, env: opts.env });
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
