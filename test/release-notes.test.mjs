import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReleaseNotes } from "../scripts/release-notes.mjs";

const CHANGELOG = `# agent-relay

## 0.2.0

### Minor Changes

- Add loop pause.
- Introduce versioned releases.

  - Install by tag.
  - Keep changelogs.

## 0.1.0

### Minor Changes

- Introduce versioned releases.

  - Install and upgrade agent-relay by release tag.
`;

test("TC-RN1 extracts the requested version section and appends the install command", () => {
  const notes = renderReleaseNotes(CHANGELOG, "0.1.0", null);
  assert.equal(
    notes,
    [
      "### Minor Changes",
      "",
      "- Introduce versioned releases.",
      "",
      "  - Install and upgrade agent-relay by release tag.",
      "",
      "## Install",
      "",
      "Read the notes above first. Any upgrade steps they name take precedence over these commands.",
      "",
      "```bash",
      "bun add -g github:35iter-cn/agent-relay#v0.1.0",
      "agent-relay service install",
      "agent-relay restart",
      "```",
    ].join("\n") + "\n",
  );
});

test("TC-RN2 with a previous tag adds the Full Changelog compare link", () => {
  const notes = renderReleaseNotes(CHANGELOG, "0.2.0", "0.1.0");
  assert.ok(notes.includes("- Add loop pause."));
  assert.ok(
    notes.includes(
      "**Full Changelog**: https://github.com/35iter-cn/agent-relay/compare/v0.1.0...v0.2.0",
    ),
  );
  assert.ok(notes.indexOf("## Install") < notes.indexOf("**Full Changelog**"));
});

test("TC-RN3 an unknown version fails instead of emitting an empty body", () => {
  assert.throws(() => renderReleaseNotes(CHANGELOG, "9.9.9", null), /no "## 9\.9\.9" section/);
});

test("TC-RN4 the first release without --previous has no compare line", () => {
  const notes = renderReleaseNotes(CHANGELOG, "0.1.0", null);
  assert.ok(!notes.includes("compare"));
});
