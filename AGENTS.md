# AGENTS.md

How to change, test, and ship this repository. For what the project does and how
to run it, read [`README.md`](README.md). Principles live next to the code they
constrain — do not restate them here:

- [`docs/PRODUCT.md`](docs/PRODUCT.md) — positioning, flows, non-goals, product invariants
- [`docs/DESIGN.md`](docs/DESIGN.md) — bounded contexts, state/table ownership, DI conventions, architecture direction, extension
- [`docs/SECURITY.md`](docs/SECURITY.md) — threat model, real protections, intentional trust

The code is the source of truth: those docs and this file point at it.

## Non-negotiables

- **Never commit to `main` directly.** Branch, push, open a PR, squash-merge.
- **Follow the principle docs.** Secrets and deployment identifiers stay out of
  the tree ([`SECURITY.md`](docs/SECURITY.md)); a new product knob is a
  `config.json` key, never an environment variable
  ([`PRODUCT.md`](docs/PRODUCT.md)); new code extends the single relay context and
  Awilix DI container described in [`DESIGN.md`](docs/DESIGN.md): pure state/rules go
  in `src/relay/domain/`, orchestration and port interfaces in
  `src/relay/application/`, repositories and external protocol adapters in
  `src/relay/adapters/`, and registration in `src/relay/register.ts`. Keep Slack and
  harness details under `src/relay/adapters/slack/` and
  `src/relay/adapters/workers/`, use no `*Port` / type-suffix names, and never import
  `SqliteDb` or SQL outside `src/relay/adapters/persistence/sqlite/` (or the generic
  `src/infra/sqlite/` infrastructure).
- **Run `bun run e2e` green when the change touches stall handling or termination.**
- **Source text is English.** Prompts, user-facing strings, and code comments are
  written in English; anything new or changed follows the same standard.

## Pre-commit

Before every commit, run these steps in order:

1. **Format:** `bun run fmt src test scripts`.
2. **Lint:** `bun run lint`.
3. **Check:** `bun run fmt:check src test scripts`, `bun run typecheck`, and
   `bun run test`.

## Tests

Local tests live in `test/*.test.ts` (Bun's `bun:test`) and e2e in
`test/e2e/*.e2e.ts`. Assert behaviour, not existence — when a fix involves a number
the user sees, assert that number.
Every bug fix observable in a real Slack/daemon flow also lands in
[`docs/UAT.md`](docs/UAT.md) as a `U-` case, or extends an existing case's steps and
assertions; never renumber or reuse a `U-` id. Purely internal defects that cannot
be observed outside unit-level behaviour stay local-test-only.
`test/fixtures/harness.ts` provides the config/fake Slack overrides/scripted-worker test
harness; `test/fixtures/rpc-hold.ts` is the real child the e2e suite spawns.
The e2e suite uses real child processes and state; only IM delivery is faked.

When adding prompt blocks or substantially growing a prompt, explain why in the PR.

## Shipping

The daemon runs from an installed package, not a checkout, and bun is the
prerequisite — `src/main.ts`'s shebang is `#!/usr/bin/env bun`.

Before every upgrade, read the target GitHub Release notes and the matching
`CHANGELOG.md` section, and run every step they name in their order.

```bash
# read the target GitHub Release notes and the matching CHANGELOG.md section first
bun add -g github:35iter-cn/agent-relay#vX.Y.Z         # install a release tag
agent-relay service install                            # write or refresh the trigger
# run every other post-install step those notes name
agent-relay restart                                    # after an upgrade, pull the new code in
agent-relay status
agent-relay --version
```

Releases follow Changesets — read [`docs/release.md`](docs/release.md): every PR that changes
the code carries a `.changeset/*.md` fragment, and merging to `main` runs
`.github/workflows/release.yml`, which bumps `package.json`, writes `CHANGELOG.md`, pushes the
annotated `vX.Y.Z` tag, and publishes the GitHub Release. `restart` asks the running daemon to
exit 75 once nothing is queued or running; the trigger pulls the new version back up. There is
no `update` or `rollback` command; roll back by reinstalling an older tag.
Unless `config.json` sets `"autoUpgrade": false`, the daemon also upgrades itself
to a newer official release; see [`docs/release.md`](docs/release.md#automatic-upgrades).

**`restart` tears down the worker cgroup.** An agent upgrading from inside its
own relay turn is in that cgroup, so send the reply first and request the restart
last.

## Live verification

Real Slack/daemon checks run on a separate relay install with its own bots and
workspace, never the local daemon that serves your own session: install the
pushed commit there, exercise its bots, and leave the local install alone.
Restarting or reinstalling the local relay tears down the worker running you.
Unit tests and `bun run e2e` stay local. Which machine and workspace that is
lives outside this repository. Set `"autoUpgrade": false` in that install's
`config.json` so it stays on the commit under test. The UAT cases themselves are in
[`docs/UAT.md`](docs/UAT.md).
