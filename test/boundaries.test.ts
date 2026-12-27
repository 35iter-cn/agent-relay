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

test("persistence boundaries: no repository proxies or raw SQL in application", () => {
  const hits: string[] = [];
  for (const file of walk(srcRoot)) {
    const rel = relative(repoRoot, file);
    const text = readFileSync(file, "utf8");
    if (/\bnew\s+Proxy\b|\bProxy</.test(text)) hits.push(`${rel}: uses Proxy`);
    if (rel.startsWith("src/application/") || rel.startsWith("src/domain/")) {
      if (/\bSqliteDb\b|\.query\(|\.prepare\(|\.transaction\(/.test(text))
        hits.push(`${rel}: reaches SQLite directly`);
      if (text.includes("storage.ts")) hits.push(`${rel}: imports storage types`);
      if (/\bApplicationServices\b/.test(text)) hits.push(`${rel}: references ApplicationServices`);
    }
    if (rel.startsWith("src/application/contracts/")) {
      const abs = dirname(file);
      for (const { spec } of specifiers(text)) {
        if (!spec.startsWith(".")) continue;
        const target = resolve(abs, spec);
        const inContracts = target.startsWith(join(srcRoot, "application", "contracts"));
        const inDomain = target.startsWith(join(srcRoot, "domain"));
        if (!inContracts && !inDomain)
          hits.push(`${rel}: contract imports outside contracts/domain (${spec})`);
      }
    }
  }
  assert.deepEqual(hits, [], `persistence boundary violations:\n${hits.join("\n")}`);
});

test("application slices depend only on contracts, shared, or their own slice", () => {
  const appRoot = join(srcRoot, "application");
  const shared = new Set(["contracts", "shared"]);
  const allowedTargets = new Set(["contracts", "shared", "services"]);
  const hits: string[] = [];
  for (const file of walk(appRoot)) {
    const rel = relative(appRoot, file);
    const slice = rel.split("/")[0];
    if (shared.has(slice)) continue;
    const text = readFileSync(file, "utf8");
    if (/\bservices\./.test(text) || /\bdb\./.test(text))
      hits.push(`${relative(repoRoot, file)}: uses legacy service bag or db`);
    for (const { spec } of specifiers(text)) {
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(file), spec);
      if (!target.startsWith(appRoot)) continue;
      const targetSlice = relative(appRoot, target).split("/")[0];
      const allowed =
        slice === "services" ? shared.has(targetSlice) : allowedTargets.has(targetSlice);
      if (targetSlice !== slice && !allowed)
        hits.push(`${relative(repoRoot, file)}: imports sibling slice ${targetSlice}`);
    }
  }
  assert.deepEqual(hits, [], `application slice violations:\n${hits.join("\n")}`);
});

test("composition root uses explicit constructors, not a spread service bag", () => {
  const text = readFileSync(join(srcRoot, "wire.ts"), "utf8");
  assert.equal(/\bApplicationServices\b/.test(text), false);
  assert.equal(/\.\.\.\s*create[A-Z]/.test(text), false);
});

test("application modules form an acyclic dependency graph", () => {
  const appRoot = join(srcRoot, "application");
  const files = walk(appRoot).map((file) => resolve(file));
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const deps: string[] = [];
    for (const { spec } of specifiers(readFileSync(file, "utf8"))) {
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(file), spec);
      if (target.startsWith(appRoot) && existsSync(target) && statSync(target).isFile())
        deps.push(target);
    }
    graph.set(file, deps);
  }
  const cycles: string[] = [];
  const state = new Map<string, number>();
  const stack: string[] = [];
  const visit = (node: string) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (state.get(next) === 1) {
        const start = stack.indexOf(next);
        cycles.push(
          [...stack.slice(start), next].map((item) => relative(srcRoot, item)).join(" -> "),
        );
      } else if (!state.has(next)) {
        visit(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const file of files) if (!state.has(file)) visit(file);
  assert.deepEqual(cycles, [], `application import cycles:\n${cycles.join("\n")}`);
});

test("legacy layer directories are gone", () => {
  for (const name of ["kernel", "ports", "cli", "bootstrap"]) {
    assert.equal(existsSync(join(srcRoot, name)), false, `src/${name} should not exist`);
  }
});
test("runtime containers live only under application/actors", () => {
  const hits: string[] = [];
  for (const file of walk(srcRoot)) {
    const rel = relative(repoRoot, file);
    if (!rel.startsWith(join("src", "application"))) continue;
    if (rel.startsWith(join("src", "application", "actors"))) continue;
    const text = readFileSync(file, "utf8");
    if (/\bRunHandles\b|\bSessionRegistry\b/.test(text)) hits.push(rel);
  }
  assert.deepEqual(hits, [], `runtime containers must stay inside actors/:\n${hits.join("\n")}`);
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

test("application dependency interfaces declare at most 12 members", () => {
  const hits: string[] = [];
  for (const file of walk(join(srcRoot, "application"))) {
    const text = readFileSync(file, "utf8");
    const re = /(?:export )?interface (\w*(?:Deps|Ops|Ports))\s*(extends [^{]+)?\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const start = m.index + m[0].length;
      let depth = 1;
      let i = start;
      while (depth > 0 && i < text.length) {
        if (text[i] === "{") depth += 1;
        else if (text[i] === "}") depth -= 1;
        i += 1;
      }
      const body = text.slice(start, i - 1);
      const members = [...body.matchAll(/^ {2}\w+\??[:<(]/gm)].length;
      if (members > 12)
        hits.push(
          `${relative(repoRoot, file)}:${text.slice(0, m.index).split("\n").length} ${m[1]} (${members})`,
        );
    }
  }
  assert.deepEqual(hits, [], `dependency interfaces over 12 members:\n${hits.join("\n")}`);
});

test("contracts carry no mutable collection aliases", () => {
  const hits: string[] = [];
  for (const file of walk(join(srcRoot, "application", "contracts"))) {
    const text = readFileSync(file, "utf8");
    if (/\bMapOps\b/.test(text)) hits.push(`${relative(repoRoot, file)}: MapOps`);
    if (/:\s*Map</.test(text)) hits.push(`${relative(repoRoot, file)}: raw Map field`);
    if (/:\s*Set</.test(text)) hits.push(`${relative(repoRoot, file)}: raw Set field`);
  }
  assert.deepEqual(hits, [], `mutable collections in contracts:\n${hits.join("\n")}`);
});
