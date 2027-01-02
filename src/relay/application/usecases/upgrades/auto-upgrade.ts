import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { AUTO_UPGRADE_BY, upgradeReason, upgradeTarget } from "../../../domain/upgrades/version.ts";
import type { UpgradeHost } from "../../ports/upgrade-host.ts";
import type { GetRestart } from "../runtime/get-restart.ts";
import type { GetRestartActivity } from "../runtime/get-restart-activity.ts";
import type { RequestRestart } from "../runtime/request-restart.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class AutoUpgrade {
  private nextCheckAt = 0;
  private target: string | null = null;
  private inFlight = false;
  private handedOff = false;

  constructor(
    private readonly upgradeHost: UpgradeHost,
    private readonly getRestart: Pick<GetRestart, "execute">,
    private readonly restartActivity: Pick<GetRestartActivity, "execute">,
    private readonly requestRestart: Pick<RequestRestart, "execute">,
    private readonly appendLog: (record: Record<string, unknown>) => void,
    private readonly checkMs: number,
  ) {}

  tick = async (): Promise<string> => {
    if (this.inFlight || this.handedOff || !this.upgradeHost.enabled) return "skipped";
    this.inFlight = true;
    try {
      const at = clockNow();
      if (at >= this.nextCheckAt) {
        this.nextCheckAt = at + this.checkMs;
        this.target = await this.lookUp();
      }
      if (!this.target) return "current";
      const slot = this.getRestart.execute();
      if (slot?.status === "pending" || slot?.status === "stopping") return "waiting";
      const busy = this.restartActivity.execute();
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
    const host = this.upgradeHost;
    try {
      const target = upgradeTarget(host.runningVersion, await host.latestRelease());
      if (target)
        this.appendLog({ event: "upgrade-available", from: host.runningVersion, to: target });
      return target;
    } catch (error) {
      this.fail("check", errorMessage(error));
      return null;
    }
  }

  private async apply(target: string): Promise<string> {
    const host = this.upgradeHost;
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
    this.appendLog({ event: "upgrade-start", from, to: target, backup });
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
    this.requestRestart.execute({
      waitMs: 0,
      by: AUTO_UPGRADE_BY,
      reason: upgradeReason(from, target),
    });
    this.appendLog({ event: "upgrade-restart", from, to: target });
    return "restarting";
  }

  private fail(stage: string, error: string): void {
    log("warn", "auto-upgrade", stage, error);
    this.appendLog({ event: "upgrade-failed", stage, error });
  }
}
