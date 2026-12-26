import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = join(repoRoot, "src");
const layers = ["domain", "application", "adapters", "infra", "cli", "ports", "kernel"];

const forbidden: Record<string, string[]> = {
  domain: ["application", "adapters", "infra", "cli", "ports", "kernel"],
  application: ["adapters", "infra", "cli", "ports", "kernel"],
  adapters: ["infra", "cli", "ports", "kernel"],
  infra: ["adapters", "cli", "ports", "kernel"],
};
const purityLayers = new Set(["domain", "application"]);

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
    while ((m = re.exec(text)))
      out.push({ spec: m[1], line: text.slice(0, m.index).split("\n").length });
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
      if (purityLayers.has(layer) && (spec.startsWith("node:") || spec.startsWith("bun:"))) {
        violations.push({
          key: `${rel}::builtin`,
          detail: `${rel}:${line} -> ${spec} (${layer} forbidden builtin)`,
        });
        continue;
      }
      if (purityLayers.has(layer) && !spec.startsWith(".")) {
        violations.push({
          key: `${rel}::package`,
          detail: `${rel}:${line} -> ${spec} (${layer} forbidden package)`,
        });
        continue;
      }
      const target = targetLayer(spec, file);
      if (target && forbidden[layer]?.includes(target)) {
        violations.push({
          key: `${rel}::${target}`,
          detail: `${rel}:${line} -> ${spec} (${layer} -> ${target})`,
        });
      }
    }
    if (layer === "domain" && /\bprocess\s*\./.test(text)) {
      violations.push({ key: `${rel}::process`, detail: `${rel} (domain uses process.*)` });
    }
  }
  return violations;
}

test("layer boundaries: no cross-layer imports beyond the dependency rule", () => {
  const violations = scan();
  assert.deepEqual(
    violations.map((v) => v.detail),
    [],
    `new layer-boundary violations:\n${violations.map((v) => v.detail).join("\n")}`,
  );
});

test("legacy layer directories are gone", () => {
  for (const name of ["kernel", "ports", "cli", "bootstrap"]) {
    assert.equal(existsSync(join(srcRoot, name)), false, `src/${name} should not exist`);
  }
});

test("closed contracts: no open index signatures in src", () => {
  const hits = [];
  for (const file of walk(srcRoot)) {
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (/\[key: string\]\s*:/.test(lines[i])) hits.push(`${relative(repoRoot, file)}:${i + 1}`);
    }
    if (/\bextends\s+Record<string,\s*unknown>/.test(text))
      hits.push(`${relative(repoRoot, file)}: extends Record<string, unknown>`);
  }
  assert.deepEqual(
    hits,
    [],
    `contracts must declare their members instead of open index signatures:\n${hits.join("\n")}`,
  );
});
