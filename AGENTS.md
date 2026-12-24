# AGENTS.md

How to change, test, and ship this repository. For what the project does and how
to run it, read [`README.md`](README.md). Principles live next to the code they
constrain — do not restate them here:

- [`docs/PRODUCT.md`](docs/PRODUCT.md) — positioning, flows, non-goals, product invariants
- [`docs/DESIGN.md`](docs/DESIGN.md) — layers, module map, routing, delivery, extension
- [`docs/SECURITY.md`](docs/SECURITY.md) — threat model, real protections, intentional trust

The code is the source of truth: those docs and this file point at it.

## Non-negotiables

- **Never commit to `main` directly.** Branch, push, open a PR, squash-merge.
- **Follow the principle docs.** Secrets and deployment identifiers stay out of
  the tree ([`SECURITY.md`](docs/SECURITY.md)); a new product knob is a
  `config.json` key, never an environment variable
  ([`PRODUCT.md`](docs/PRODUCT.md)); layer imports obey
  `test/boundaries.test.ts` ([`DESIGN.md`](docs/DESIGN.md)).
- **`bun run lint` and `bun test` green before a push.** `bun run e2e` green when
  the change touches stall handling or termination.
- **No `any` in `src/` or `test/`.** `bun run lint` is the gate: oxlint reports an
  explicit `any` as an error in both trees, and any warning fails the run too.
  Name the value instead — a record type, `unknown` plus a narrowing check, or a
  single `as` at the boundary where a fixture seeds a partial row.
  `bun run typecheck` covers `src/` only, so the linter is what watches `test/`.
- **Source text is English.** Prompts, user-facing strings, and code comments are
  written in English; anything new or changed follows the same standard.

## Tests

`bun test` runs `test/<module>.test.ts`, one file per module. Name cases
`TC-<group><n>` and never renumber or reuse an id. Assert the behaviour, not the
existence — when a fix involves a number the user sees, assert that number.
`test/fixtures/rpc-stub.ts` is the in-process worker double;
`test/fixtures/rpc-hold.ts` is the real child the e2e suites spawn.
`bun run e2e` runs `test/e2e/*.e2e.ts`: real processes, real state, only the IM
delivery faked.

`bun run lint` runs oxlint over `src/` and `test/` with `.oxlintrc.json`:
`correctness` rules and `typescript/no-explicit-any` are errors, and
unused-variable plus the redundant-spread lints are off — the snapshot idiom
`for (const x of [...collection])` is how listener loops guard against a
callback that unsubscribes while the loop is still walking it.

The first-turn prompt has a budget (`test/prompts.test.ts`,
`FIRST_TURN_PROMPT_BUDGET`). Adding a capability the model must know about means
raising that number on purpose and saying why in the PR.

## Shipping

The daemon runs from an installed package, not a checkout, and bun is the
prerequisite — `src/main.ts`'s shebang is `#!/usr/bin/env bun`.

```bash
bun add -g github:35iter-cn/agent-relay#vX.Y.Z         # install a release tag
agent-relay service install                            # write the trigger (once)
agent-relay restart                                   # after an upgrade, pull the new code in
```

Releases follow Changesets — read [`docs/release.md`](docs/release.md): every PR that changes
the code carries a `.changeset/*.md` fragment, and merging to `main` runs
`.github/workflows/release.yml`, which bumps `package.json`, writes `CHANGELOG.md`, pushes the
annotated `vX.Y.Z` tag, and publishes the GitHub Release. `restart` asks the running daemon to
exit 75 once nothing is queued or running; the trigger pulls the new version back up. There is
no `update` or `rollback` command; roll back by reinstalling an older tag.

**`restart` tears down the worker cgroup.** An agent upgrading from inside its
own relay turn is in that cgroup, so send the reply first and request the restart
last.

## Live verification

Real Slack/daemon checks run on a separate relay install with its own bots and
workspace, never the local daemon that serves your own session: install the
pushed commit there, exercise its bots, and leave the local install alone.
Restarting or reinstalling the local relay tears down the worker running you.
Unit tests and `bun run e2e` stay local. Which machine and workspace that is
lives outside this repository.
