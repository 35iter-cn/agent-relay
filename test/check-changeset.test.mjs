import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate, main } from "../scripts/check-changeset.mjs";

function withChangesets(files) {
  const dir = mkdtempSync(join(tmpdir(), "changeset-check-"));
  mkdirSync(join(dir, ".changeset"), { recursive: true });
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, ".changeset", name), body);
  return dir;
}

test("TC-CC1 a valid minor fragment passes and names the bump", () => {
  const dir = withChangesets({
    "0-1-0.md": '---\n"agent-relay": minor\n---\n\nIntroduce versioned releases.\n',
    "README.md": "# Changesets\n",
  });
  const result = evaluate(join(dir, ".changeset"));
  assert.equal(result.ok, true);
  assert.match(result.message, /0-1-0\.md: minor/);
  rmSync(dir, { recursive: true, force: true });
});

test("TC-CC2 no fragments fails and prints the required format", () => {
  const dir = withChangesets({ "README.md": "# Changesets\n" });
  const result = evaluate(join(dir, ".changeset"));
  assert.equal(result.ok, false);
  assert.match(result.message, /"agent-relay": minor/);
  assert.match(result.message, /skip-changelog/);
  rmSync(dir, { recursive: true, force: true });
});

test("TC-CC3 a fragment that does not bump agent-relay fails", () => {
  const dir = withChangesets({
    "empty.md": '---\n"other-pkg": patch\n---\n\nNothing for agent-relay.\n',
  });
  assert.equal(evaluate(join(dir, ".changeset")).ok, false);
  rmSync(dir, { recursive: true, force: true });
});

test("TC-CC4 --skip passes without reading any fragment", () => {
  const dir = withChangesets({});
  const original = process.argv;
  process.argv = ["bun", "check-changeset.mjs", "--skip"];
  let code;
  try {
    code = main(["--skip"]);
  } finally {
    process.argv = original;
  }
  assert.equal(code, 0);
  rmSync(dir, { recursive: true, force: true });
});
