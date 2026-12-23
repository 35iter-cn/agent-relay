import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

test("TC-28 the adapter keeps no cross-call reply state", () => {
  const source = readFileSync(new URL("../src/adapters/platforms/slack.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /new WeakMap\(\)/, "slack must not hold a WeakMap across calls");
});
