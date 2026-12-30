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

A change that alters how an operator upgrades lists the commands to run, in order, in its fragment.

## Beta snapshots

Pushing a commit whose message contains `[pre-release]` to a non-`main` branch runs the
`snapshot-beta` workflow. It computes the next version from `origin/main`'s `package.json` plus
the branch's changeset fragments, writes the beta version only into the commit referenced by
the prerelease tag, and publishes `vX.Y.Z-beta.<timestamp>` as a GitHub prerelease. The branch's
`package.json` is not changed, so merging the branch later needs no version cleanup; install a
beta by tag (`bun add -g github:35iter-cn/agent-relay#vX.Y.Z-beta.<timestamp>`), and auto-upgrade
ignores prereleases.

## Installing and upgrading

Install and upgrade by tag, never by commit sha. Before every upgrade, read the target version's
GitHub Release notes and the matching `CHANGELOG.md` section, plus those of any skipped releases.
The steps in those notes take precedence over the `Install` block at the end of each Release page.

```bash
# read the target GitHub Release notes and the matching CHANGELOG.md section first
bun add -g github:35iter-cn/agent-relay#v0.1.0   # any released tag
agent-relay service install                      # write or refresh the startup trigger
# run every other post-install step those notes name
agent-relay restart                              # after an upgrade
agent-relay status
agent-relay --version
```

`service install` writes the startup trigger on a first install and refreshes it on an upgrade.
On macOS and Windows, `agent-relay service install --refresh` keeps a running trigger whose
daemon entry is unchanged. A drop-in that overrides `ExecStart` makes `service install` refuse;
update that drop-in by hand before restarting.

Rolling back means reinstalling an older tag the same way, with `"autoUpgrade": false` in
`config.json` so the daemon does not move forward again. For a release whose entry says
`BREAKING:` with a state-database note, restore the database backup before restarting.

## Automatic upgrades

Unless `config.json` sets `"autoUpgrade": false`, a supervised daemon installed globally from
GitHub reads the latest official release at startup and every `AUTO_UPGRADE_CHECK_MS` (6 hours).
Prereleases, drafts, and releases that are not newer than the running version are ignored. The
daemon waits until no job is running or queued and the last finished job has settled, then backs
up the state database to `backups/` in the config directory (the newest
`AUTO_UPGRADE_BACKUPS`, 3, are kept), runs `bun add -g github:35iter-cn/agent-relay#vX.Y.Z`,
runs the new package's `service install --refresh`, and requests a graceful restart. The new
process posts `N1003` instead of `N1002`.

Failures are logged as `upgrade-failed` and retried at the next check. A refused
`service install` leaves the old process running on the newly installed package. Automatic
upgrades cannot perform manual steps, so a release that needs operator action beyond
`service install` should say so in its notes.

## Recovering a failed release

The release job is idempotent: rerunning it (Actions → release → Run workflow) finishes whatever
is missing — a pushed version commit without its tag gets tagged, a missing Release page gets
created, and a complete state is left untouched. If the tag exists but points at the wrong commit,
the job fails instead of moving the tag; publish a new patch version to correct it. If `release.yml`
itself is broken, fix it on a branch and rerun; the first release publishes `0.1.0` from the
fragment `.changeset/0-1-0.md`, so nothing half-formed is ever tagged before that works.
`agent-relay --version` reports the installed package version, so after installing a tag it prints that tag (`0.1.0` for the first release).
