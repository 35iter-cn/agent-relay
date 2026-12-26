#!/usr/bin/env bun
/**
 * UAT: mid-turn interjection, against grok's real ACP harness.
 *
 * grok does not advertise `_meta.steering`: it refuses a second prompt locally,
 * `abort` waits for the harness to answer `cancelled`, and the prompt right after
 * is accepted.
 *
 * Usage: bun scripts/uat-acp-interrupt.mjs [grok] [cwd]
 * Exits non-zero on failure and prints what it saw.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGrokPooledWorker } from "../src/adapters/workers/grok.ts";

const kind = process.argv[2] ?? "grok";
if (kind !== "grok") {
  console.error(`unknown harness: ${kind}; grok is the only ACP harness left`);
  process.exit(2);
}
const cwd = process.argv[3] ?? mkdtempSync(join(tmpdir(), "uat-acp-"));

const log = (level, ...parts) => console.log(`  [${level}]`, ...parts);
const worker = createGrokPooledWorker({
  bin: kind,
  session: `uat-${Date.now()}`,
  cwd,
  env: process.env,
  log,
});

const fails = [];
function check(ok, label, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) fails.push(label);
}

const timeout = (ms, fallback) => new Promise((resolve) => setTimeout(() => resolve(fallback), ms));

try {
  const state = await Promise.race([worker.state(), timeout(30_000, null)]);
  check(Boolean(state?.sessionId), "handshake", state?.sessionId ?? "no session");

  const events = [];
  worker.onEvent((record) => events.push(record.type));

  const mode = worker.steerMode;
  console.log(`harness steer mode: ${mode}`);

  const first = worker
    .prompt({ text: "Describe in one sentence what you are doing now." })
    .catch((error) => `ERR ${error.message}`);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  const steer = await Promise.race([
    worker.steer({ text: "One interjection: read only this message." }),
    timeout(35_000, "timeout"),
  ]);
  check(steer === null, "mid-turn steer is refused locally", String(steer));

  const abortedAt = Date.now();
  const abortResult = await Promise.race([worker.abort(), timeout(15_000, "timeout")]);
  const abortMs = Date.now() - abortedAt;
  check(abortResult !== "timeout", "abort returns", `${abortMs}ms`);
  check(events.includes("agent_settled"), "the stopped turn settles", events.join(","));

  const again = await Promise.race([
    worker.prompt({ text: "Only say: ok" }).catch((error) => `ERR ${error.message}`),
    timeout(60_000, "timeout"),
  ]);
  check(again !== "timeout", "a prompt right after abort is accepted", String(again));
  check(
    !String(again).includes("already has an active"),
    "no concurrent-prompt refusal",
    String(again),
  );

  await Promise.race([first, timeout(5_000, "pending")]);
  await worker.close();
} catch (error) {
  console.error("ERROR", error?.stack ?? error);
  fails.push("exception");
}

if (fails.length) {
  console.error(`\n${fails.length} failed: ${fails.join(", ")}`);
  process.exit(1);
}
console.log("\nall checks passed");
