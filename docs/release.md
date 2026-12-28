# Releases and versioning

agent-relay ships as tagged releases on GitHub. Versions are SemVer; the first release is
`0.1.0`. Every merged change to agent-relay produces the next version automatically.

## How a release happens

1. A pull request that changes agent-relay includes a changeset fragment under `.changeset/`.
2. Merging to `main` runs `.github/workflows/release.yml`, which bumps the version, writes
   `CHANGELOG.md`, commits `chore(release): vX.Y.Z`, pushes an annotated tag `vX.Y.Z`, and
   publishes the GitHub Release built from that changelog section.
3. Pull requests that only touch docs or chores may carry the `skip-changelog` label instead;
   such a merge publishes nothing.

The bump level is chosen by the PR author and checked in review: `patch` for fixes, `minor` for
additive changes, `major` once agent-relay reaches `1.0.0`. Before `1.0.0` a breaking change uses
`minor` plus a paragraph starting with `BREAKING:` that names the migration.

## Writing a fragment

Create `.changeset/<slug>.md`:

```markdown
---
"agent-relay": minor
---

Add `loop pause` and `loop resume`.

BREAKING: `loop stop` no longer removes the loop directory; use `loop delete`. Back up the state
database first; rolling the code back does not downgrade the schema automatically.
```

The first body line becomes the release bullet; continuation lines are indented under it. The
fragment is the only input the release job reads — version numbers, tags, and releases are all
computed after the merge, so concurrent PRs never guess each other's version.

## Installing and upgrading

Install and upgrade by tag, never by commit sha:

```bash
bun add -g github:35iter-cn/agent-relay#v0.1.0   # any released tag
agent-relay restart                              # after an upgrade
```

Rolling back means reinstalling an older tag the same way. For a release whose entry says
`BREAKING:` with a state-database note, restore the database backup before restarting.

## Recovering a failed release

The release job is idempotent: rerunning it (Actions → release → Run workflow) finishes whatever
is missing — a pushed version commit without its tag gets tagged, a missing Release page gets
created, and a complete state is left untouched. If the tag exists but points at the wrong commit,
the job fails instead of moving the tag; publish a new patch version to correct it. If `release.yml`
itself is broken, fix it on a branch and rerun; the first release publishes `0.1.0` from the
fragment `.changeset/0-1-0.md`, so nothing half-formed is ever tagged before that works.
`agent-relay --version` reports the installed package version, so after installing a tag it prints that tag (`0.1.0` for the first release).
