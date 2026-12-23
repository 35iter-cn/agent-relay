import { renderHelp } from "../../cli/help.mjs";

export const SERVICE_VERBS = [
  {
    verb: "install",
    usage: "service install",
    detail: [
      "write this platform's trigger so the supervisor runs the daemon and pulls it back after a restart",
      "Linux: a systemd user unit; macOS: a LaunchAgent as your user or a LaunchDaemon when run with sudo; Windows: a logon task, or a boot S4U task when run elevated",
      "the user the trigger runs as is resolved from the installing environment (macOS sudo uses $SUDO_USER), never hardcoded",
      "Windows boot tasks use S4U: they start at boot without storing a password, with the current user's local profile but no network credentials for remote Windows-auth resources",
      "macOS LaunchDaemons run as the installing user, but FileVault and a locked login keychain can still prevent ~/.config and stored credentials from being read before first unlock",
      "Linux runs the daemon through your login shell ($SHELL -lc 'exec …'), so workers get the PATH your shell configures",
      "no usable $SHELL (unknown shell or a path with whitespace): ExecStart is the direct [bun, cli.mjs, serve]",
      "a login shell reads ~/.profile, not ~/.bashrc: bash keeps PATH in ~/.profile, fish in config.fish",
      "refuses when a drop-in already overrides ExecStart, or when there is no supervisor (no-supervisor)",
      "reports a legacy `agent-relay@<platform>.service` still enabled — both triggers would race for the pid lock",
    ],
    example: "service install",
  },
  { verb: "uninstall", usage: "service uninstall", detail: ["remove the trigger; the daemon is left as it is"] },
  { verb: "status", usage: "service status", detail: ["what is written and whether the supervisor has it running"] },
];

const SECTIONS = [
  {
    heading: "restart",
    lines: [
      "the daemon exits 75 when asked to restart; the trigger pulls it back",
      "systemd Restart=always and launchd KeepAlive do this; on Windows the task runs a wrapper that starts serve again on 75",
      "the wrapper ends on any other exit code, which is why `down` without a trigger exits 0",
      "a Windows task installed before the wrapper does not come back on its own: run `service install` again",
    ],
  },
  { heading: "exit", lines: ["0 installed / uninstalled / reported | 3 refused: no-supervisor or a drop-in override"] },
];

const SUMMARY = [
  "the supervisor that keeps the daemon alive, one trigger per platform",
  "install writes it, restart relies on it, status reports it",
];

export function serviceHelp() {
  return renderHelp({ title: "agent-relay service — the trigger that keeps the daemon alive", summary: SUMMARY, verbs: SERVICE_VERBS, sections: SECTIONS });
}