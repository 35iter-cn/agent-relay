#!/usr/bin/env bun
// The trigger is text this machine recognizes, not a string we talk to ourselves: hand the generated unit to the system's
// parser; only if it passes is it written correctly. An installed trigger nobody verified is exactly the source of "installs but won't start".
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { systemdUnit } = await import("../../src/adapters/service/systemd.ts");
const { launchdPlist } = await import("../../src/adapters/service/launchd.ts");

const failures = [];
function check(name, ok, detail = "") {
  if (ok) {
    process.stdout.write(`ok ${name}\n`);
    return;
  }
  failures.push(name);
  process.stdout.write(`FAIL ${name}${detail ? ` — ${detail}` : ""}\n`);
}

const CLI = join(import.meta.dir, "..", "..", "src", "cli", "index.ts");
const dir = mkdtempSync(join(tmpdir(), "relay-unit-e2e-"));

function parse(file, args) {
  const res = spawnSync(args[0], [...args.slice(1), file], { encoding: "utf8" });
  return { code: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

if (process.platform === "linux" && existsSync("/run/systemd/system")) {
  const unit = join(dir, "agent-relay.service");
  writeFileSync(unit, systemdUnit({ execPath: process.execPath, cliPath: CLI }));
  const real = parse(unit, ["systemd-analyze", "verify"]);
  check(
    "systemd accepts the generated unit",
    real.code === 0 && !/Failed to/.test(real.out),
    real.out.trim(),
  );

  const broken = join(dir, "agent-relay-broken.service");
  writeFileSync(
    broken,
    systemdUnit({ execPath: process.execPath, cliPath: CLI }).replace(
      "Restart=always",
      "Restart=alwayz",
    ),
  );
  const wrong = parse(broken, ["systemd-analyze", "verify"]);
  check(
    "the same check rejects a unit with a bad directive value",
    /Failed to/.test(wrong.out),
    wrong.out.trim(),
  );
} else {
  process.stdout.write("skip systemd unit: no systemd on this machine\n");
}

if (process.platform === "darwin") {
  const plist = join(dir, "agent-relay.plist");
  writeFileSync(plist, launchdPlist({ execPath: "/opt/homebrew/bin/bun", cliPath: CLI }));
  const lint = parse(plist, ["plutil", "-lint"]);
  check(
    "launchd accepts the generated plist",
    lint.code === 0 && /OK/.test(lint.out),
    lint.out.trim(),
  );
} else {
  process.stdout.write("skip launchd plist: not macOS\n");
}

if (failures.length) {
  process.stderr.write(`\n${failures.length} failure(s)\n`);
  process.exit(1);
}
process.stdout.write("\nservice unit e2e ok\n");
process.exit(0);
