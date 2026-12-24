import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

test("TC-28 the adapter keeps no cross-call reply state", () => {
  for (const name of ["slack.ts", "slack-api.ts", "slack-socket.ts", "slack-notify.ts", "slack-threads.ts"]) {
    const source = readFileSync(new URL(`../src/adapters/platforms/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /new WeakMap\(\)/, `slack must not hold a WeakMap across calls (${name})`);
  }
});
