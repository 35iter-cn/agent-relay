import type { UpgradeHost } from "../contracts/upgrade.ts";
import type { RestartRepoOps } from "../contracts/runtime.ts";
import { AUTO_UPGRADE_CHECK_MS } from "../shared/limits.ts";
import { log } from "../shared/log.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { AUTO_UPGRADE_BY, upgradeReason, upgradeTarget } from "../../domain/upgrade/version.ts";
import type { RestartService } from "./restart-handle.ts";

export interface AutoUpgradeDeps {
  host: UpgradeHost;
  restart: Pick<RestartService, "busyCounts" | "requestRestart">;
  restartRepo: Pick<RestartRepoOps, "get">;
  now: () => number;
  appendLog: (record: Record<string, unknown>) => void;
  checkMs?: number;
}

export class AutoUpgrade {
  private nextCheckAt = 0;
  private target: string | null = null;
  private inFlight = false;
  private handedOff = false;

  constructor(private readonly deps: AutoUpgradeDeps) {}

  tick = async (): Promise<string> => {
    if (this.inFlight || this.handedOff) return "skipped";
    this.inFlight = true;
    try {
      const at = this.deps.now();
      if (at >= this.nextCheckAt) {
        this.nextCheckAt = at + (this.deps.checkMs ?? AUTO_UPGRADE_CHECK_MS);
        this.target = await this.lookUp();
      }
      if (!this.target) return "current";
      const slot = this.deps.restartRepo.get();
      if (slot?.status === "pending" || slot?.status === "stopping") return "waiting";
      const busy = this.deps.restart.busyCounts();
      if (busy.active > 0 || busy.fresh > 0) return "waiting";
      const target = this.target;
      this.target = null;
      return await this.apply(target);
    } catch (error) {
      this.fail("upgrade", errorMessage(error));
      return "failed";
    } finally {
      this.inFlight = false;
    }
  };

  private async lookUp(): Promise<string | null> {
    const { host } = this.deps;
    try {
      const target = upgradeTarget(host.runningVersion, await host.latestRelease());
      if (target)
        this.deps.appendLog({ event: "upgrade-available", from: host.runningVersion, to: target });
      return target;
    } catch (error) {
      this.fail("check", errorMessage(error));
      return null;
    }
  }

  private async apply(target: string): Promise<string> {
    const { host } = this.deps;
    const from = host.runningVersion;
    if (!(await host.supervised())) {
      this.fail("supervisor", "no active supervisor");
      return "failed";
    }
    const installed = host.installedVersion();
    if (installed !== from && installed !== target) {
      this.fail("install", `installed package ${installed} differs from the running ${from}`);
      return "failed";
    }
    const backup = host.backupState(from);
    this.deps.appendLog({ event: "upgrade-start", from, to: target, backup });
    if (installed !== target) {
      const step = await host.installRelease(target);
      if (!step.ok) {
        this.fail("install", step.error ?? "install failed");
        return "failed";
      }
    }
    const now = host.installedVersion();
    if (now !== target) {
      this.fail("install", `installed package reports ${now || "no version"}`);
      return "failed";
    }
    const service = await host.refreshService();
    if (!service.ok) {
      this.fail("service", service.error ?? "service install failed");
      return "failed";
    }
    this.handedOff = true;
    this.deps.restart.requestRestart({
      waitMs: 0,
      by: AUTO_UPGRADE_BY,
      reason: upgradeReason(from, target),
    });
    this.deps.appendLog({ event: "upgrade-restart", from, to: target });
    return "restarting";
  }

  private fail(stage: string, error: string): void {
    log("warn", "auto-upgrade", stage, error);
    this.deps.appendLog({ event: "upgrade-failed", stage, error });
  }
}
