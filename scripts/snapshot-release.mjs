import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { installBlock } from "./release-notes.mjs";

const LEVELS = { patch: 0, minor: 1, major: 2 };

export function collectBumps(changesetDir) {
  const bumps = [];
  for (const name of readdirSync(changesetDir)) {
    if (!name.endsWith(".md") || name === "README.md") continue;
    const text = readFileSync(join(changesetDir, name), "utf8");
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!frontmatter) continue;
    for (const line of frontmatter[1].split("\n")) {
      const match = /"([^"]+)"\s*:\s*(patch|minor|major)/.exec(line);
      if (match) bumps.push({ file: name, pkg: match[1], level: match[2] });
    }
  }
  return bumps;
}

export function maxLevel(bumps) {
  let best = null;
  for (const bump of bumps) {
    if (best === null || LEVELS[bump.level] > LEVELS[best]) best = bump.level;
  }
  return best;
}

export function nextVersion(current, level) {
  const [major, minor, patch] = current.split(/[+-]/)[0].split(".").map(Number);
  if (level === "major") return `${major + 1}.0.0`;
  if (level === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function renderSnapshotNotes(bumps, tag, changesetDir) {
  const sections = [];
  for (const level of ["major", "minor", "patch"]) {
    const names = bumps.filter((bump) => bump.level === level).map((bump) => bump.file);
    if (!names.length) continue;
    const bodies = names.map((name) => {
      const text = readFileSync(join(changesetDir, name), "utf8");
      const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
      const lines = body.split("\n");
      return [`- ${lines[0].trim()}`, ...lines.slice(1)].join("\n");
    });
    sections.push(
      `### ${level[0].toUpperCase()}${level.slice(1)} Changes\n\n${bodies.join("\n\n")}`,
    );
  }
  return `${sections.join("\n\n")}\n\n${installBlock(tag).join("\n")}\n`;
}

export function buildSnapshot({ packageJson, changesetDir, timestamp, baseVersion = null }) {
  const bumps = collectBumps(changesetDir);
  const level = maxLevel(bumps);
  if (!level) throw new Error(`no fragment bumps a package in ${changesetDir}`);
  const current = String(baseVersion ?? packageJson.version ?? "");
  const base = current.split(/[+-]/)[0];
  const openCycle = /-(?:beta|alpha)\./.test(current);
  const version = `${openCycle ? base : nextVersion(base, level)}-beta.${timestamp}`;
  return { version: `v${version}`, notes: renderSnapshotNotes(bumps, `v${version}`, changesetDir) };
}

export function syncPackageVersion(path, version) {
  const pkg = JSON.parse(readFileSync(path, "utf8"));
  if (pkg.version === version) return false;
  pkg.version = version;
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
  return true;
}

export function main(argv) {
  let out = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") out = argv[++i];
  }
  if (!out) {
    console.error("usage: bun scripts/snapshot-release.mjs --out <file>");
    return 2;
  }
  const root = new URL("..", import.meta.url).pathname;
  const timestamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const result = buildSnapshot({
    packageJson: JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
    changesetDir: join(root, ".changeset"),
    timestamp,
  });
  writeFileSync(out, result.notes);
  syncPackageVersion(join(root, "package.json"), result.version.replace(/^v/, ""));
  console.log(`VERSION=${result.version}`);
  return 0;
}

import { writeFileSync } from "node:fs";

if (process.argv[1]?.endsWith("snapshot-release.mjs")) {
  process.exit(main(process.argv.slice(2)));
}
