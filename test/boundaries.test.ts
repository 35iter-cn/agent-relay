import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = join(repoRoot, "src");
const layers = ["kernel", "domain", "adapters", "infra", "cli", "ports"];

const forbidden: Record<string, string[]> = {
  kernel: ["adapters"],
  domain: ["infra", "adapters", "kernel"],
  infra: ["kernel", "adapters"],
  adapters: ["kernel", "cli"],
};
const domainForbiddenBuiltins = new Set(["node:fs", "bun:sqlite"]);

const allowedViolations = new Set([
  "src/domain/jobs/delivery.ts::infra",
  "src/domain/jobs/media.ts::infra",
  "src/domain/jobs/lease.ts::builtin",
  "src/domain/jobs/media.ts::builtin",
  "src/domain/jobs/signals.ts::builtin",
  "src/domain/loops/cron.ts::infra",
  "src/domain/loops/history.ts::infra",
  "src/domain/loops/history.ts::builtin",
  "src/domain/loops/history.ts::process",
  "src/domain/loops/model.ts::infra",
  "src/domain/loops/prompt.ts::builtin",
  "src/domain/notices/service.ts::infra",
  "src/domain/notices/target.ts::builtin",
  "src/domain/replies.ts::infra",
  "src/domain/threads/identity.ts::builtin",
  "src/domain/threads/store.ts::builtin",
  "src/domain/threads/store.ts::process",
  "src/domain/jobs/lease.ts::process",
  "src/kernel/turn.ts::adapters",
  "src/kernel/workers.ts::adapters",
]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out;
}

function layerOf(file: string): string | null {
  const top = relative(srcRoot, file).split("/")[0];
  return layers.includes(top) ? top : null;
}

function targetLayer(spec: string, fromFile: string): string | null {
  if (!spec.startsWith(".")) return null;
  const abs = resolve(dirname(fromFile), spec);
  if (!abs.startsWith(srcRoot)) return null;
  const top = relative(srcRoot, abs).split("/")[0];
  return layers.includes(top) ? top : null;
}

function specifiers(text: string): Array<{ spec: string; line: number }> {
  const out: Array<{ spec: string; line: number }> = [];
  const patterns = [
    /(?:^|\n)\s*(?:import|export)[^'"]*from\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) out.push({ spec: m[1], line: text.slice(0, m.index).split("\n").length });
  }
  return out;
}

interface Violation {
  key: string;
  detail: string;
}

function scan(): Violation[] {
  const violations: Violation[] = [];
  for (const file of walk(srcRoot)) {
    const layer = layerOf(file);
    if (!layer) continue;
    const rel = relative(repoRoot, file);
    const text = readFileSync(file, "utf8");
    for (const { spec, line } of specifiers(text)) {
      if (layer === "domain" && domainForbiddenBuiltins.has(spec)) {
        violations.push({ key: `${rel}::builtin`, detail: `${rel}:${line} -> ${spec} (domain forbidden builtin)` });
        continue;
      }
      const target = targetLayer(spec, file);
      if (target && forbidden[layer]?.includes(target)) {
        violations.push({ key: `${rel}::${target}`, detail: `${rel}:${line} -> ${spec} (${layer} -> ${target})` });
      }
    }
    if (layer === "domain" && /\bprocess\s*\./.test(text)) {
      violations.push({ key: `${rel}::process`, detail: `${rel} (domain uses process.*)` });
    }
  }
  return violations;
}

test("layer boundaries: no new cross-layer imports", () => {
  const violations = scan();
  const fresh = violations.filter((v) => !allowedViolations.has(v.key));
  assert.deepEqual(
    fresh.map((v) => v.detail),
    [],
    `new layer-boundary violations:\n${fresh.map((v) => v.detail).join("\n")}`,
  );
});

test("layer boundaries: kernel does not import adapters", () => {
  const violations = scan().filter((v) => v.key.endsWith("::adapters") && v.key.startsWith("src/kernel/"));
  const fresh = violations.filter((v) => !allowedViolations.has(v.key));
  assert.deepEqual(fresh.map((v) => v.detail), [], `kernel -> adapters violations:\n${fresh.map((v) => v.detail).join("\n")}`);
});