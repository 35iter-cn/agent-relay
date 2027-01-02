import { asClass, asFunction, asValue, InjectionMode, type AwilixContainer } from "awilix";
import type { RelayConfig } from "../infra/config/types.ts";
import { PACKAGE_DIR } from "../infra/config/config.ts";
import { AutoUpgrade } from "./auto-upgrade.ts";
import { createUpgradeHost, isGlobalInstall } from "./upgrade-host.ts";
import type { UpgradeHost, UpgradeStep } from "./upgrade-types.ts";

const disabled = (error: string): UpgradeStep => ({ ok: false, error });

const disabledUpgradeHost: UpgradeHost = {
  enabled: false,
  runningVersion: "",
  installedVersion: () => "",
  latestRelease: async () => null,
  supervised: async () => false,
  backupState: () => "",
  installRelease: async () => disabled("upgrade-disabled"),
  refreshService: async () => disabled("upgrade-disabled"),
};

export function registerUpgrades(container: AwilixContainer, override?: UpgradeHost | null): void {
  container.register({
    packageDir: asValue(PACKAGE_DIR),
    upgradeHost:
      override !== undefined
        ? asValue(override ?? disabledUpgradeHost)
        : asFunction(
            ({
              config,
              packageDir,
              backupState,
            }: {
              config: RelayConfig;
              packageDir: string;
              backupState: (from: string) => string;
            }) => {
              if (config.autoUpgrade === false || !isGlobalInstall(packageDir))
                return disabledUpgradeHost;
              return createUpgradeHost(config, { packageDir, backupState });
            },
            { injectionMode: InjectionMode.PROXY },
          ).singleton(),
    autoUpgrade: asClass(AutoUpgrade).singleton(),
  });
}
