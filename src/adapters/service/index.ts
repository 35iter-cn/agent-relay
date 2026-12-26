import { launchdAdapter } from "./launchd.ts";
import { systemdAdapter } from "./systemd.ts";
import { taskSchedulerAdapter } from "./task-scheduler.ts";
import type { ServiceAdapter, ServiceConfig, ServiceDeps } from "./types.ts";

/**
 * The supervisor that keeps the daemon alive. One adapter per platform; the contract each
 * keeps:
 * - `status()` → `{kind, installed, active}` — what is written, and whether it runs.
 * - `start()/stop()/install()/uninstall()` → `{ok: true}` or `{ok: false, error}`.
 *   Nothing throws: a failed supervisor action is a fact to report, not a crash.
 *
 * A platform with no adapter (or a machine whose supervisor is absent) gets the `none`
 * adapter: `up` detaches a serve of its own, and `service install` refuses `no-supervisor`.
 */
function noneAdapter(): ServiceAdapter {
  return {
    kind: "none",
    async status() {
      return { kind: "none", installed: false, active: false };
    },
    async start() {
      return { ok: false, error: "no-supervisor" };
    },
    async stop() {
      return { ok: false, error: "no-supervisor" };
    },
    async install() {
      return { ok: false, error: "no-supervisor" };
    },
    async uninstall() {
      return { ok: false, error: "no-supervisor" };
    },
  };
}

export function serviceFor(config: ServiceConfig, deps: ServiceDeps = {}): ServiceAdapter {
  const platform = deps.platform ?? process.platform;
  if (platform === "linux") return systemdAdapter(config, deps);
  if (platform === "darwin") return launchdAdapter(config, deps);
  if (platform === "win32") return taskSchedulerAdapter(config, deps);
  return noneAdapter();
}
