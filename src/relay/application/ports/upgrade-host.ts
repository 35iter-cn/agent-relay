import type { ReleaseInfo } from "../../domain/upgrades/version.ts";

export interface UpgradeStep {
  ok: boolean;
  error?: string;
}

export interface UpgradeHost {
  enabled: boolean;
  runningVersion: string;
  installedVersion(): string;
  latestRelease(): Promise<ReleaseInfo | null>;
  supervised(): Promise<boolean>;
  backupState(from: string): string;
  installRelease(version: string): Promise<UpgradeStep>;
  refreshService(): Promise<UpgradeStep>;
}
