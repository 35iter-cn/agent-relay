# Security

Threat model for this **single-user, self-hosted local daemon**. Read this before
adding auth, sandboxes, allowlists, or env filtering — most of those would fight
the product. Product intent: [`PRODUCT.md`](PRODUCT.md).

## Threat model

The operator runs one relay as their own OS user. Slack tokens and state live under
`~/.config/agent-relay/`. Workers are local coding agents with the same privileges
as that user. The network face is Slack Socket Mode outbound plus an outbound
GitHub release check for automatic upgrades — there is no public HTTP endpoint.

| Asset                                     | Who may touch it                                    |
| ----------------------------------------- | --------------------------------------------------- |
| Slack bot / app tokens in `config.json`   | The operator; never the git tree                    |
| SQLite DB, command queue, logs, downloads | Same OS user (directory `0700`, files `0600`)       |
| Local agent process                       | Same user; tools run with that user's rights        |
| Slack channel traffic                     | Anyone the workspace already lets into that channel |

Out of scope as primary threats: multi-tenant isolation, untrusted co-users on the
same machine, and turning Slack into an authenticated API gateway. Those are not
this product.

## What the code protects

- **Secrets stay out of the repo.** Tokens, channel ids, tenant or host names, and
  home paths live in `~/.config/agent-relay/`, never in sources. The Slack manifest
  ships only as the anonymous template under `docs/slack-bot/`.
  `test/privacy.test.ts` scans `src/`, `test/`, `scripts/`, and `examples/` for
  leaked platform ids and private host patterns.
- **Private file modes.** `ensurePrivateDir` forces directories to `0700`;
  atomic JSON, daily JSONL logs, the command queue, instance lock, prompt files,
  identity cache, backups, and Slack downloads write files `0600` inside those
  dirs (the relay CLI shim is executable `0700`).
- **Single instance.** `src/relay/adapters/runtime/instance-lock.ts` holds
  `serve-slack.pid` with the holder's pid and `/proc` start ticks; a second live
  process fails to acquire and `serve` exits 1. A dead or replaced holder is
  treated as stale.
- **Bot→bot hop cap.** `MAX_RELAY_HOPS` (60) stops unbounded relay loops in one
  thread; a person speaking clears the budget.
- **OpenCode binds locally.** The OpenCode worker starts
  `opencode serve --hostname=127.0.0.1 --port=0`, reads a generated password from
  startup output, and talks HTTP Basic to that loopback port only.
- **Socket Mode.** Inbound Slack events arrive over the app's outbound WebSocket;
  no public webhook URL is required or exposed.
- **Automatic upgrades trust the project's GitHub releases.** Only a non-prerelease
  `vX.Y.Z` tag newer than the running version is installed, always from
  `github:35iter-cn/agent-relay`. The pre-upgrade database backup is `0600` in a
  `0700` `backups/` directory. `"autoUpgrade": false` turns the check off.

## Intentionally trusted — do not "harden" these

These boundaries are product decisions. Agents **must not** add restrictions here
without an explicit human request that changes the product:

- **Same-user local control plane.** The CLI talks to the daemon by dropping JSON
  into `~/.config/agent-relay/relay-slack.cmd/` (`0700` / `0600`). That queue is
  trusted the way the user's own shell is trusted. Do **not** add command approval
  gates, challenge/response, or a second auth layer on the queue.
- **Workers inherit the daemon environment.** `workerEnvWithShim` copies
  `process.env`, strips the relay's own turn/platform/UAT variables, sets
  `AGENT_RELAY_CONFIG_DIR`, and rewrites `PATH` to prepend the relay shim. It
  passes no per-turn identity env; CLI identity comes from the harness session
  id. Do **not** add generic env filtering or secret scrubbing that would break
  harness logins and toolchains.
- **Local agent execution is unsandboxed.** ACP permission requests are
  auto-answered toward allow (`allow_always`, then `allow_once`, then any
  `allow*`) in `choosePermissionOption`. Claude's `bypassPermissions` is an
  operator setting in `~/.claude/settings.json`, not something the relay sets —
  and the relay does not wrap tools in a path jail. Do **not** add filesystem
  sandboxes or per-tool approval UI in the relay.
- **Any channel member can trigger a bot.** There is no `allowedUser` and no
  channel whitelist in `config.json`; unknown keys are refused. Do **not** add
  user or channel allowlists "for safety."
- **Markdown local-path attachments.** Absolute local paths in agent answers may
  be uploaded up to `MAX_MEDIA_BYTES` (100 MB) in `src/infra/fs/media.ts`. That is
  deliberate for posting build artifacts from the machine. Do **not** block local
  paths by default.
- **In-turn CLI via the shim.** Workers resolve `agent-relay` to this daemon's
  own CLI (`src/relay/adapters/workers/relay-bin.ts`), so `thread read`, schedule, and
  restart hit the running instance. That coupling is intentional.

## Known boundaries (candid)

Documented so agents do not invent protections that are not there — and so a
deliberate change can be proposed with eyes open:

- **No log redaction.** stderr JSON and daily JSONL append records as-is; tokens
  or paths that land in a log line are not scrubbed.
- **SQLite relies on directory mode.** The DB file itself is not separately
  chmod'd beyond what the engine creates; protection is the config dir's `0700`.
- **Worker env is the daemon env.** Anything the service user can read, a worker
  can usually read too (API keys in the environment, SSH agent, cloud CLIs).
- **Slack trust equals workspace trust.** Anyone who can post in a shared channel
  can drive the bot; with Claude `bypassPermissions` (or ACP auto-allow), that can
  mean arbitrary local tools. Mitigations belong in Slack membership and harness
  settings (`permissions.deny`, etc.), not in a relay allowlist.
- **Inbound Slack downloads are capped separately** (`MAX_BYTES` 20 MB per file,
  few attachments) — that is abuse/size control on Slack→disk, not a substitute
  for channel ACL.
