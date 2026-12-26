import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

test("TC-28 the adapter keeps no cross-call reply state", () => {
  for (const name of ["platform.ts", "api.ts", "socket.ts", "notify.ts", "threads.ts"]) {
    const source = readFileSync(new URL(`../src/adapters/slack/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(
      source,
      /new WeakMap\(\)/,
      `slack must not hold a WeakMap across calls (${name})`,
    );
  }
});
