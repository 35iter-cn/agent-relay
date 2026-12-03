#!/usr/bin/env bun
/**
 * UAT: mid-turn interjection, against a real harness binary.
 *
 * What it checks, per harness capability:
 *   - a harness that advertises `_meta.steering` (opencode) takes the text and
 *     the turn keeps running — no cancel, no second prompt;
 *   - a harness that does not (grok) refuses locally, `abort` waits for the
 *     harness to answer `cancelled`, and the prompt right after is accepted.
 *
 * Usage: bun scripts/uat-acp-interrupt.mjs [opencode|grok] [cwd]
 * Exits non-zero on failure and prints what it saw.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpencodeWorker } from "../src/workers/opencode.mjs";
import { createGrokWorker } from "../src/workers/grok.mjs";

const kind = process.argv[2] ?? "opencode";
const cwd = process.argv[3] ?? mkdtempSync(join(tmpdir(), "uat-acp-"));
const factory = kind === "grok" ? createGrokWorker : createOpencodeWorker;

const log = (level, ...parts) => console.log(`  [${level}]`, ...parts);
const worker = factory({ bin: kind, session: `uat-${Date.now()}`, cwd, env: process.env, log });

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

  const first = worker.prompt({ text: "用一句话说明你现在在做什么。" }).catch((error) => `ERR ${error.message}`);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  const steer = await Promise.race([worker.steer({ text: "插一句：只看这句话。" }), timeout(35_000, "timeout")]);
  if (mode === "native") {
    check(steer === "steered", "mid-turn steer is injected", String(steer));
  } else {
    check(steer === null, "mid-turn steer is refused locally", String(steer));
  }

  const abortedAt = Date.now();
  const abortResult = await Promise.race([worker.abort(), timeout(15_000, "timeout")]);
  const abortMs = Date.now() - abortedAt;
  check(abortResult !== "timeout", "abort returns", `${abortMs}ms`);
  check(events.includes("agent_settled"), "the stopped turn settles", events.join(","));

  const again = await Promise.race([
    worker.prompt({ text: "只说：ok" }).catch((error) => `ERR ${error.message}`),
    timeout(60_000, "timeout"),
  ]);
  check(again !== "timeout", "a prompt right after abort is accepted", String(again));
  check(!String(again).includes("already has an active"), "no concurrent-prompt refusal", String(again));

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
