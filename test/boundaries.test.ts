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

test("runtime state collections live only under application/actors", () => {
  const hits: string[] = [];
  const legacy =
    /\b(RunHandles|SessionRegistry|MapOps|mapGet|mapSet|mapHas|mapDelete|sessionJobHandlers|runtimeInbounds)\b/;
  const field =
    /(?:^|\n)\s*(?:(?:private|public|protected|readonly|static|declare)\s+)*[\w$?]+\s*(?::\s*(?:Map|Set)\s*<|= new (?:Map|Set)\b)/;
  for (const file of walk(srcRoot)) {
    const rel = relative(repoRoot, file);
    if (!rel.startsWith(join("src", "application"))) continue;
    if (rel.startsWith(join("src", "application", "actors"))) continue;
    const text = readFileSync(file, "utf8");
    if (legacy.test(text)) hits.push(`${rel}: legacy runtime container name`);
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (field.test(`\n${lines[i]}`)) hits.push(`${rel}:${i + 1}: state collection field`);
    }
  }
  assert.deepEqual(
    hits,
    [],
    `runtime state collections must stay inside actors/:\n${hits.join("\n")}`,
  );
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

test("application dependency interfaces own at most 12 members, including inherited", () => {
  const hits: string[] = [];
  const declarations = new Map<
    string,
    { file: string; line: number; own: number; extends: string[] }
  >();
  const re = /(?:export )?interface (\w*)\s*(extends [^{]+)?\{/g;
  for (const file of walk(join(srcRoot, "application"))) {
    const text = readFileSync(file, "utf8");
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
      const own = [...body.matchAll(/^ {2}\w+\??[:<(]/gm)].length;
      const inherited = (m[2] ?? "")
        .replace(/^extends\s+/, "")
        .split(",")
        .map((name) => name.trim().split(/[<\s]/)[0])
        .filter(Boolean);
      declarations.set(m[1], {
        file: relative(repoRoot, file),
        line: text.slice(0, m.index).split("\n").length,
        own,
        extends: inherited,
      });
    }
  }
  const total = (name: string, seen = new Set<string>()): number => {
    if (seen.has(name)) return 0;
    seen.add(name);
    const decl = declarations.get(name);
    if (!decl) return 0;
    return decl.own + decl.extends.reduce((sum, parent) => sum + total(parent, seen), 0);
  };
  for (const [name, decl] of declarations) {
    if (!/Deps$|Ops$|Ports$/.test(name)) continue;
    const members = total(name);
    if (members > 12) hits.push(`${decl.file}:${decl.line} ${name} (${members})`);
  }
  assert.deepEqual(hits, [], `dependency interfaces over 12 members:\n${hits.join("\n")}`);
});

test("persistence has one cache-free repository and typed ports", () => {
  const hits: string[] = [];
  if (existsSync(join(srcRoot, "application", "contracts", "repositories.ts")))
    hits.push("src/application/contracts/repositories.ts: unused contract exists");
  for (const file of walk(join(srcRoot, "adapters", "persistence"))) {
    const rel = relative(repoRoot, file);
    const text = readFileSync(file, "utf8");
    if (/\b(jobCache|convCache|hydrate\w*)\b/.test(text))
      hits.push(`${rel}: identity cache/hydrate helper`);
  }
  const repoFile = join(srcRoot, "adapters", "persistence", "repositories.ts");
  const repoText = readFileSync(repoFile, "utf8");
  if (/\braw\s*[,:}]/.test(repoText)) hits.push("repositories.ts: raw() pass-through");
  const portFile = join(srcRoot, "application", "contracts", "persistence.ts");
  const portText = readFileSync(portFile, "utf8");
  if (/\bunknown\b/.test(portText))
    hits.push("src/application/contracts/persistence.ts: untyped unknown parameter/result");
  for (const file of walk(srcRoot)) {
    const rel = relative(repoRoot, file);
    const text = readFileSync(file, "utf8");
    if (/\.repos\.db\b/.test(text)) hits.push(`${rel}: reaches repos.db`);
  }
  assert.deepEqual(hits, [], `persistence boundary violations:\n${hits.join("\n")}`);
});

test("contracts avoid mutable collections and legacy map aliases", () => {
  const hits: string[] = [];
  for (const file of walk(join(srcRoot, "application", "contracts"))) {
    const rel = relative(repoRoot, file);
    const text = readFileSync(file, "utf8");
    if (/\b(MapOps|mapGet|mapSet|mapHas|mapDelete|slotFor)\b/.test(text))
      hits.push(`${rel}: legacy map alias`);
    if (/\b(?:Map|Set)\s*</.test(text) || /\bnew\s+(?:Map|Set)\b/.test(text))
      hits.push(`${rel}: mutable collection in contract`);
  }
  assert.deepEqual(hits, [], `mutable collections in contracts:\n${hits.join("\n")}`);
});

test("application never assigns persisted aggregate lifecycle fields directly", () => {
  const fields = [
    "status",
    "parts",
    "receipts",
    "steers",
    "answer",
    "code",
    "error",
    "updatedAt",
    "createdAt",
    "lease",
    "startedAt",
    "elapsedMs",
    "cutoffAt",
    "cutoffBasis",
    "stallNotifiedAt",
    "stallSilenceMs",
    "stallReason",
    "stallTool",
    "stallRunningMs",
    "stallCancelled",
    "loopNoticeCount",
    "loopNoticeAt",
    "loopParkedAt",
    "parkedRoundMinutes",
    "loopOutput",
    "loopRoundStatus",
    "loop",
    "waitingFirstFrame",
    "turnStartedAt",
    "turnWaitingAt",
    "activity",
    "lastActivityAt",
    "waitFor",
    "attempts",
    "deliveryAttempts",
    "deliveryFailedAt",
    "deliveryError",
    "deliveryRetryAt",
    "emptyRetryAt",
    "noticeSent",
    "askDeclines",
    "askDeclinedAt",
    "askRestart",
    "noop",
    "mergedInto",
    "raw",
    "dueAt",
    "expiresAt",
    "lateMs",
    "inbound",
    "kind",
    "chain",
    "title",
    "cron",
    "botId",
    "state",
    "lastRunAt",
    "lastRunId",
    "lastRound",
    "lastOutcome",
    "lastSkipAt",
    "failStreak",
    "lastMessageId",
    "rootText",
    "lastMsgTs",
    "messageId",
    "channel",
    "harnessSessionId",
    "harnessSessionFile",
    "deliveryCtx",
    "noticeId",
    "resetReason",
    "resetSession",
    "activeJob",
    "threadId",
    "session",
    "key",
    "prompt",
    "promptFile",
    "promptInline",
    "autoTerminated",
    "instanceId",
    "progress",
    "waitLoggedAt",
    "completedAt",
    "cancelledAt",
    "cancelledBy",
    "waitedMs",
    "finishedJobs",
  ];
  const assign = new RegExp(
    `(?<![=!<>])\\b(?!this\\b)[\\w.$]+\\.(?:${fields.join("|")})\\s*=(?!=)`,
  );
  const hits: string[] = [];
  for (const file of walk(join(srcRoot, "application"))) {
    const rel = relative(repoRoot, file);
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (assign.test(lines[i])) hits.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
    }
  }
  assert.deepEqual(hits, [], `direct lifecycle field assignments:\n${hits.join("\n")}`);
});

test("domain and application avoid global IO, time, timers, and Buffer", () => {
  const hits: string[] = [];
  const stripInterfaces = (text: string) => {
    let out = text;
    for (;;) {
      const start = out.search(/\binterface\s+\w+[^{]*\{/);
      if (start < 0) return out;
      const open = out.indexOf("{", start);
      let depth = 1;
      let i = open + 1;
      while (depth > 0 && i < out.length) {
        if (out[i] === "{") depth += 1;
        else if (out[i] === "}") depth -= 1;
        i += 1;
      }
      out = out.slice(0, start) + out.slice(i);
    }
  };
  const stripComments = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const forbiddenGlobal =
    /(?<![\w.])(?:Buffer\b|Date\.now\b|setTimeout\s*\(|setInterval\s*\(|clearTimeout\s*\(|clearInterval\s*\()/;
  for (const layer of purityLayers) {
    for (const file of walk(join(srcRoot, layer))) {
      const rel = relative(repoRoot, file);
      const code = stripInterfaces(stripComments(readFileSync(file, "utf8")));
      const lines = code.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (forbiddenGlobal.test(lines[i]))
          hits.push(`${rel}:${i + 1}: global time/timer/Buffer (${lines[i].trim()})`);
        if (layer === "domain" && /\b(process|console|fetch)\s*\./.test(lines[i]))
          hits.push(`${rel}:${i + 1}: domain global IO (${lines[i].trim()})`);
      }
    }
  }
  assert.deepEqual(hits, [], `purity violations:\n${hits.join("\n")}`);
});

test("application has no temporary forwarding or cross-object bind", () => {
  const hits: string[] = [];
  const bad = /__tmp\d+|\.\.\.\s*args:\s*Parameters<|\.bind\s*\(/;
  for (const file of walk(join(srcRoot, "application"))) {
    const rel = relative(repoRoot, file);
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (bad.test(lines[i])) hits.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
    }
  }
  const wireLines = readFileSync(join(srcRoot, "wire.ts"), "utf8").split("\n");
  for (let i = 0; i < wireLines.length; i += 1) {
    if (bad.test(wireLines[i])) hits.push(`src/wire.ts:${i + 1}: ${wireLines[i].trim()}`);
  }
  assert.deepEqual(hits, [], `forwarding/bind violations:\n${hits.join("\n")}`);
});

test("every contract file is used inside src", () => {
  const hits: string[] = [];
  const files = walk(join(srcRoot, "application", "contracts"));
  const all = walk(srcRoot).map((file) => ({ file, text: readFileSync(file, "utf8") }));
  for (const file of files) {
    const base = file.split("/").at(-1) ?? "";
    const used = all.some(
      ({ file: other, text }) =>
        other !== file && (text.includes(`contracts/${base}`) || text.includes(`./${base}`)),
    );
    if (!used) hits.push(`${relative(repoRoot, file)}: unused contract`);
  }
  assert.deepEqual(hits, [], `unused contracts:\n${hits.join("\n")}`);
});
