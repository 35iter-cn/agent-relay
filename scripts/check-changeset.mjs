const REQUIRED = [
  "Create .changeset/<slug>.md with frontmatter naming the bump:",
  "",
  "  ---",
  '  "agent-relay": minor',
  "  ---",
  "",
  "The body is the user-facing changelog entry. Pure docs/chore PRs may use the",
  "`skip-changelog` label instead.",
];

export function evaluate(changesetDir) {
  let files = [];
  try {
    files = readdirSync(changesetDir).filter(
      (name) => name.endsWith(".md") && name !== "README.md",
    );
  } catch {
    return {
      ok: false,
      message: `no .changeset directory at ${changesetDir}\n${REQUIRED.join("\n")}`,
    };
  }
  const bumps = [];
  for (const name of files) {
    const text = readFileSync(join(changesetDir, name), "utf8");
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!match) continue;
    const bump = /"agent-relay"\s*:\s*(patch|minor|major)/.exec(match[1]);
    if (bump) bumps.push(`${name}: ${bump[1]}`);
  }
  if (!bumps.length) {
    return {
      ok: false,
      message: `no changeset fragment bumps "agent-relay".\n${REQUIRED.join("\n")}`,
    };
  }
  return { ok: true, message: `changeset fragments found (${bumps.join(", ")})` };
}

export function main(argv) {
  const skip = argv.includes("--skip");
  if (skip) {
    console.log("changeset check skipped (--skip requested)");
    return 0;
  }
  const result = evaluate(new URL(`../.changeset`, import.meta.url).pathname);
  console.log(result.message);
  return result.ok ? 0 : 1;
}

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

if (process.argv[1]?.endsWith("check-changeset.mjs")) {
  process.exit(main(process.argv.slice(2)));
}
