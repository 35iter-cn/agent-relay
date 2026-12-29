const INSTALL = "github:35iter-cn/agent-relay";
const WEB = "https://github.com/35iter-cn/agent-relay";

export { INSTALL, WEB };

export function installBlock(tag) {
  return [
    "## Install",
    "",
    "Read the notes above first. Any upgrade steps they name take precedence over these commands.",
    "",
    "```bash",
    `bun add -g ${INSTALL}#${tag}`,
    "agent-relay service install",
    "agent-relay restart",
    "```",
  ];
}

export function renderReleaseNotes(changelogText, version, previousTag) {
  const lines = changelogText.split("\n");
  const heading = `## ${version}`;
  const start = lines.findIndex((line) => line.trimEnd() === heading);
  if (start === -1) throw new Error(`CHANGELOG.md has no "## ${version}" section`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const entries = [];
  for (const line of lines.slice(start + 1, end)) {
    entries.push(line.replace(/\s+$/, ""));
  }
  while (entries.length && entries[0] === "") entries.shift();
  while (entries.length && entries[entries.length - 1] === "") entries.pop();
  if (!entries.length) throw new Error(`CHANGELOG.md section "## ${version}" is empty`);

  const parts = [entries.join("\n"), "", ...installBlock(`v${version}`)];
  if (previousTag) {
    const prev = previousTag.startsWith("v") ? previousTag : `v${previousTag}`;
    parts.push("", `**Full Changelog**: ${WEB}/compare/${prev}...v${version}`);
  }
  return `${parts.join("\n")}\n`;
}

export function main(argv) {
  let version = null;
  let previousTag = null;
  let out = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--previous") previousTag = argv[++i];
    else if (argv[i] === "--out") out = argv[++i];
    else if (!version) version = argv[i];
  }
  if (!version || !out) {
    console.error("usage: bun scripts/release-notes.mjs <version> [--previous <tag>] --out <file>");
    return 2;
  }
  const changelogPath = new URL(`../CHANGELOG.md`, import.meta.url);
  const notes = renderReleaseNotes(readFileSync(changelogPath, "utf8"), version, previousTag);
  writeFileSync(out, notes);
  console.log(`release notes for v${version} written to ${out}`);
  return 0;
}

import { readFileSync, writeFileSync } from "node:fs";

if (process.argv[1]?.endsWith("release-notes.mjs")) {
  process.exit(main(process.argv.slice(2)));
}
