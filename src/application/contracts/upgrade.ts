import type { ReleaseInfo } from "../../domain/upgrade/version.ts";

export interface UpgradeStep {
  ok: boolean;
  error?: string;
}

export interface UpgradeHost {
  runningVersion: string;
  installedVersion(): string;
  latestRelease(): Promise<ReleaseInfo | null>;
  supervised(): Promise<boolean>;
  backupState(from: string): string;
  installRelease(version: string): Promise<UpgradeStep>;
  refreshService(): Promise<UpgradeStep>;
}
