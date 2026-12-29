import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLog } from "../src/infra/logging/log.ts";
import { localDay } from "../src/domain/shared/time.ts";

const FIXED = Date.parse("2026-12-29T00:00:00.000Z");

test("TC-LG1 a dir-backed log mirrors every line into daemon-<day>.jsonl", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-log-"));
  const captured: string[] = [];
  const log = createLog({ write: (line) => captured.push(line), now: () => FIXED, dir });
  log("info", "hello", { a: 1 });
  const file = join(dir, `daemon-${localDay(FIXED)}.jsonl`);
  assert.ok(existsSync(file), "the detail stream lands on disk without any supervisor setup");
  const row = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(row.ts, new Date(FIXED).toISOString());
  assert.equal(row.level, "info");
  assert.equal(row.msg, 'hello {"a":1}');
  assert.equal(captured.length, 1, "the original sink still receives the line");
});

test("TC-LG2 an unwritable file sink never breaks logging or the stream mirror", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-log-"));
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "x");
  const captured: string[] = [];
  const log = createLog({
    write: (line) => captured.push(line),
    now: () => FIXED,
    dir: join(blocker, "sub"),
  });
  assert.doesNotThrow(() => log("warn", "still delivered"));
  assert.match(captured.join(""), /still delivered/);
});
