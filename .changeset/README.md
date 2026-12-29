# Changesets

Each pull request that changes agent-relay includes a Markdown fragment in this directory:
frontmatter declares the bump (`patch`, `minor`, or `major` for `"agent-relay"`), and the body is
the user-facing changelog entry that becomes the release note. The first body line is the bullet;
continuation lines are indented under it. Before 1.0.0 a breaking change uses `minor` plus a
`BREAKING:` paragraph in the body; from 1.0.0 on it must use `major`. A change that alters how an operator upgrades lists the
commands to run, in order.

Pure docs/chore PRs may carry the `skip-changelog` label instead of a fragment.

Merging to `main` runs `.github/workflows/release.yml`: it bumps the version, writes
`CHANGELOG.md`, commits `chore(release): vX.Y.Z`, tags `vX.Y.Z`, and publishes the GitHub Release.
Do not run `changeset version` by hand unless `docs/release.md` tells you to recover a failed run.
