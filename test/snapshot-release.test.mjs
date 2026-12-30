import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectBumps,
  maxLevel,
  nextVersion,
  buildSnapshot,
  syncPackageVersion,
} from "../scripts/snapshot-release.mjs";

function withFragments(files) {
  const dir = mkdtempSync(join(tmpdir(), "snapshot-"));
  mkdirSync(join(dir, ".changeset"), { recursive: true });
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, ".changeset", name), body);
  return dir;
}

test("TC-SN1 bumps follow the highest fragment level against package.json", () => {
  assert.equal(nextVersion("0.1.0", "minor"), "0.2.0");
  assert.equal(nextVersion("0.1.0", "patch"), "0.1.1");
  assert.equal(nextVersion("0.9.9", "major"), "1.0.0");
  assert.equal(nextVersion("0.2.0-beta.20261228070850", "patch"), "0.2.1");
  assert.equal(nextVersion("0.2.0-beta.20261228070850", "minor"), "0.3.0");
  assert.equal(nextVersion("0.2.0-beta.20261228070850", "major"), "1.0.0");
  const dir = withFragments({
    "a.md": '---\n"agent-relay": patch\n---\n\nFix one.\n',
    "b.md": '---\n"agent-relay": minor\n---\n\nAdd two.\n',
  });
  const bumps = collectBumps(join(dir, ".changeset"));
  assert.equal(maxLevel(bumps), "minor");
  const result = buildSnapshot({
    packageJson: { version: "0.1.0" },
    changesetDir: join(dir, ".changeset"),
    timestamp: "20261228120000",
  });
  assert.equal(result.version, "v0.2.0-beta.20261228120000");
  rmSync(dir, { recursive: true, force: true });
});

test("TC-SN2 notes group entries by level and pin the beta install tag", () => {
  const dir = withFragments({
    "fix.md": '---\n"agent-relay": patch\n---\n\nFix the leak.\n',
    "feat.md": '---\n"agent-relay": minor\n---\n\nRework internals.\n\n  - detail line\n',
  });
  const result = buildSnapshot({
    packageJson: { version: "0.1.0" },
    changesetDir: join(dir, ".changeset"),
    timestamp: "20261228120000",
  });
  assert.ok(result.notes.indexOf("### Minor Changes") < result.notes.indexOf("### Patch Changes"));
  assert.ok(result.notes.includes("- Rework internals.\n\n  - detail line"));
  assert.ok(
    result.notes.includes(
      "bun add -g github:35iter-cn/agent-relay#v0.2.0-beta.20261228120000\nagent-relay service install\nagent-relay restart\n",
    ),
  );
  rmSync(dir, { recursive: true, force: true });
});

test("TC-SN3 no bumping fragment fails instead of publishing a bare beta", () => {
  const dir = withFragments({ "notes-only.md": "# not a fragment\n" });
  assert.throws(
    () =>
      buildSnapshot({
        packageJson: { version: "0.1.0" },
        changesetDir: join(dir, ".changeset"),
        timestamp: "20261228120000",
      }),
    /no fragment bumps/,
  );
  rmSync(dir, { recursive: true, force: true });
});

test("TC-SN4 the package version is synced to the beta version and left alone once equal", () => {
  const dir = mkdtempSync(join(tmpdir(), "snapshot-pkg-"));
  const path = join(dir, "package.json");
  writeFileSync(path, '{\n  "name": "agent-relay",\n  "version": "0.1.0"\n}\n');
  assert.equal(syncPackageVersion(path, "0.2.0-beta.20261228120000"), true);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    name: "agent-relay",
    version: "0.2.0-beta.20261228120000",
  });
  assert.equal(syncPackageVersion(path, "0.2.0-beta.20261228120000"), false);
  rmSync(dir, { recursive: true, force: true });
});

test("TC-SN5 repeat betas keep the open cycle's target instead of bumping again", () => {
  const dir = withFragments({ "a.md": '---\n"agent-relay": minor\n---\n\nAdd one.\n' });
  const result = buildSnapshot({
    packageJson: { version: "0.2.0-beta.20261228122715" },
    changesetDir: join(dir, ".changeset"),
    timestamp: "20261228150000",
  });
  assert.equal(result.version, "v0.2.0-beta.20261228150000");
  rmSync(dir, { recursive: true, force: true });
});

test("TC-SN6 an explicit main base version wins over a stale branch package version", () => {
  const dir = withFragments({
    "fix.md": '---\n"agent-relay": patch\n---\n\nFix one.\n',
  });
  const result = buildSnapshot({
    packageJson: { version: "0.3.0" },
    changesetDir: join(dir, ".changeset"),
    timestamp: "20261228120000",
    baseVersion: "0.3.1",
  });
  assert.equal(result.version, "v0.3.2-beta.20261228120000");
  assert.ok(
    result.notes.includes("bun add -g github:35iter-cn/agent-relay#v0.3.2-beta.20261228120000"),
  );
  rmSync(dir, { recursive: true, force: true });
});
