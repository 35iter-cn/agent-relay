# Design

How `src/` is layered, what each layer owns, and the rules that keep the model intact.
Product intent is in [`PRODUCT.md`](PRODUCT.md); threat model in
[`SECURITY.md`](SECURITY.md).

## Architecture

`agent-relay` models one business context, `relay`, using DDD-lite layering with
ports and adapters. There is no set of small bounded contexts per table and no
aggregate-root ceremony; domain state and pure rules live in `domain/`, action
orchestration lives in `application/`, and I/O or protocol translation lives in
`adapters/`.

| Path | Role |
| --- | --- |
| `src/shared/` | Pure helpers and neutral contracts: ids/time/bytes/chunk/mime/errors, neutral messaging values (`ReplyTarget`, `InboundDelivery`, `MediaFile`, `ProgressMark`), limits, logging sink |
| `src/relay/domain/` | Pure domain types, state transitions and rules per capability: `conversations/`, `turns/`, `delivery/`, `schedules/`, `loops/`, `notices/`, `souls/`, `runtime/` (restart state) and `upgrades/` (version rules) |
| `src/relay/application/ports/` | Contracts the core depends on: repository interfaces, Slack ports, worker contract, prompt files, meta store and `UpgradeHost` |
| `src/relay/application/usecases/` | Action and orchestration classes per capability: command-independent use cases, query/catalog helpers, `TurnService`/`LoopService` facades and the restart/runtime use cases (`GetRestart`, `RequestRestart`, `CancelRestart`, `CheckRestart`, `CloseRestartSlot`) |
| `src/relay/adapters/persistence/sqlite/` | SQLite repository implementations and row mapping: `ConversationStore`, `TurnStore`, `DeliveryStore`, `ScheduleStore`, `LoopStore`, `NoticeStore`, `SoulStore`, `RestartStore`, `MetaStore`, `SlackStateStore` |
| `src/relay/adapters/slack/` | Slack anti-corruption layer: `model/` (routing, mentions, events, thread keys/messages, Markdown AST -> rich_text/table renderer and raw `markdown` block renderer), client/adapters (Socket Mode, Web API, uploads, thread reader, membership/identity, status board) and `usecases/` |
| `src/relay/adapters/workers/` | Harness adapters (ACP pools, pi/omp/codex/grok/claude/opencode runtime, process lifecycle, event normalization, relay shim) |
| `src/relay/adapters/commands/` | Inbound operator protocol: `model.ts`, `file-command-queue.ts`, `dispatch-command.ts`, `drain-commands.ts` and action handlers under `handlers/` |
| `src/relay/adapters/runtime/` | OS service wrappers, instance lock and the release/upgrade host adapter |
| `src/relay/register.ts` | Single Awilix registration module for the whole relay context |
| `src/infra/` | Generic infrastructure: config, SQLite open/migrations/storage provider, filesystem, logging, built-in prompt files, timers, UAT limits |
| `src/cli/` | Entry/assembly layer: command tree, IO/identity, `serve` daemon shell (`daemon.ts`), composition root (`composition.ts`) |
| `src/main.ts` | Sole executable entry (bootstrap) |

Dependency direction:

- `domain/` contains no SQLite, filesystem, process, Slack or worker transport imports.
  State objects keep their local transition methods and pure rules; they are plain
  domain records/entities, not aggregate roots that own repositories.
- `application/` depends on `domain/` and `ports/` only. Use cases orchestrate state
  transitions, persistence through repository ports, logging, events and side effects.
  Application code never imports a concrete SQLite store or Slack/worker adapter.
- `adapters/` implements ports. Slack and harness protocol translation stays in
  `adapters/slack/` and `adapters/workers/`; their models never enter the domain layer.
  SQL and row mapping for every table lives in `adapters/persistence/sqlite/`.
- `src/cli/composition.ts` is the only composition root; it creates the Awilix container,
  registers infrastructure values and storage, calls `registerRelay`, resolves the
  top-level collaborators once and exports `createRelay`. `src/main.ts` is the sole
  process entry; `src/cli/main.ts` dispatches commands, and the `serve` command runs the
  daemon shell in `src/cli/daemon.ts`.
- Naming describes meaning, not a type role: no `*Port`, `*Impl`, or `*Dto` suffixes.
  Interfaces are named for what they are (`ConversationRepository`,
  `DeliveryRepository`, `SlackWorkspace`, `WorkerFactory`). Application use cases are
  named for their action (`AcceptInbound`, `CancelTurn`, `GetRestart`,
  `RequestRestart`, `SettleRound`, `CreateSchedule`, `SaveSoul`).

## State and addressing

SQLite file `relay-slack.db` under the config dir (`PRAGMA journal_mode = WAL`) is
the single source of truth. Tables have one owning domain module, while their SQL
implementations live under `src/relay/adapters/persistence/sqlite/`:

| Table | Owner module | Repository implementation |
| --- | --- | --- |
| `threads`, `conversations` | conversations | `ConversationStore` |
| `turns`, `turn_steers` | turns | `TurnStore` |
| `deliveries`, `delivery_parts` | delivery | `DeliveryStore` |
| `schedules` | schedules | `ScheduleStore` |
| `loops`, `loop_rounds` | loops | `LoopStore` |
| `notices` | notices | `NoticeStore` |
| `souls` | souls | `SoulStore` |
| `thread_speakers`, `thread_relay_hops`, `alert_mutes` | slack | `SlackStateStore` |
| `restart` | runtime | `RestartStore` |
| `meta` | infra | `MetaStore` |

Address records by their ids: conversations and loop rounds by numeric row id,
turns by `turn-N`, and loops by id string. `slack-<ts>-<bot>` is the Slack
inbound/routing label built in `src/relay/adapters/slack/model/thread-key.ts` and
parsed only inside Slack integration; harness worker sessions use `conversation-<id>`
from the `Conversation` domain state.

Migrations live in `src/infra/sqlite/migrations/`. Migration 011 is a hard-cutover
schema migration: it creates the new tables, migrates legacy jobs/loops/parts best
effort, reconciles `loops.last_round` with the highest migrated round, and drops the
legacy tables (`jobs*`, `round_history`, `conversations`, `job_receipts`,
`loop_round_stamps`). Downgrading across that migration is unsupported; reinstalling
an older version loses new-schema data. A pre-migration database backup is still
written by the existing upgrade path.

## Inbound routing and turn execution

Slack inbound events are classified in
`src/relay/adapters/slack/model/route.ts`; hop budget is `MAX_RELAY_HOPS` (60,
`src/shared/limits.ts`). A person's message clears the budget; past the cap the
relay refuses further handoff and posts a notice. Bot authors cannot inherit the
human speaker or the single-bot fallback.

A turn has a single authoritative state: `src/relay/domain/turns/model.ts` methods on
the `Turn` state object persist through `TurnRepository`. The lifecycle is
`queued -> running -> answered -> done`, with `retrying`, `failed`, `cancelled`,
`interrupted` as the other outcomes. Every state write loads the live turn before
mutating and saves explicitly; modules never hold a stale snapshot across awaits.

Conversations serialize turns: at most one turn per conversation is in
`running/answered/retrying`, enforced by a partial unique index. A message that
arrives while a turn is running is steered (native harnesses) or replaces a
non-native turn; otherwise it queues behind it.

Turn orchestration is split into small application collaborators rather than one
large service: `TurnCatalog` (domain-state persistence and queries through
`TurnRepository`), `TurnEvents` (drain and `round-outcome` events), `WorkerPool`
(worker handles, idle timers, event routing), `TurnPreparer` (prompt assembly and
session reset), `TurnRunner` (one turn run), `TurnDeliveryFlow` (answer delivery,
retry and finish), `TurnWatchdog` (stall and loop health), `TurnScheduler` (queue
drain), `TurnControl` (interrupt/abort), `TurnProgress` (Agent Sessions status) and
`TurnOrphanFlow` (synthetic auto-wake turns). A settled conversation or round worker
that later reports activity opens an `auto_wake` turn in the same conversation or
round thread; empty synthetic turns are quiet. Single actions are use cases:
`AcceptInbound`, `SteerWake`, `CancelTurn`, `RestartTurn`, `RedeliverTurn`,
`StopSession`, `RecoverTurns`, `TickTurns` and `ReplyTurn`. `TurnService` is a
thin facade kept for callers and the returned `services` map.

The loop dependency is one-way: turns read loop round data through
`LoopRoundCatalog`, while loops create turns through `TurnCatalog` and subscribe to
`TurnEvents`'s `round-outcome` event in `SettleRound`; turn code never calls
`LoopService`.

## Delivery semantics

Delivery is an outbox. When a turn reaches a terminal answer, the delivery module
stores the target, content and part ledger; delivery is idempotent per part
(`message_id`, content hash, `uncertain_since` for locate-or-send) and retries with
the text or media policy (`DELIVERY_RETRY_WINDOW_MS` / `MEDIA_RETRY_WINDOW_MS` in
`src/relay/domain/delivery/plan.ts`). One turn posts at most one terminal message
(split into parts when long).

- **Conversation turns** deliver their terminal text as a thread reply. Empty turns
  are retried once; a turn whose delivery fails enters `retrying` until the window
  expires, then fails with `E4001` and attempts to announce it in-thread or in the
  system group.
- **Loop rounds** deliver through a notice: the first delivery posts a notice under
  the loop group with the round title; later schedule/wake or auto-wake turns
  targeting that round reply in the round's first message thread. Quiet rounds (empty
  or a trailing `NOOP` line) become state `quiet` and do not post.
- **Notices** are relay-authored, replyable status messages with their own binding
  and `N*`/`E*` code table (`src/relay/domain/notices/replies.ts`).

### Slack rendering

The `slackFormat` config key chooses how `ComposeSlackReply` turns outbound text into
Block Kit `blocks`:

- **`"rich_text"` (default).** The AST renderer in
  `src/relay/adapters/slack/model/markdown.ts` emits `rich_text` sections, nested
  `rich_text_list` elements (`indent` 0-8, ordered `offset` when a list continues
  after a sub-list or across messages), `rich_text_preformatted` code blocks,
  `rich_text_quote`, dividers, and `table` blocks capped at 100 rows, 20 columns and
  10,000 cell characters per table and per message. Distinct top-level blocks get a
  blank spacer line inside the `rich_text` block, while list items stay compact; long
  lists continue numbered across parts.
- **`"markdown"`.** The raw Markdown is sent as `markdown` blocks so Slack
  translates headings, lists, tables and native paragraph spacing itself. `markdown`
  blocks are messages-only and ignore `block_id`; cumulative Markdown text per payload
  is capped at 12,000 characters. The relay splits long output at block boundaries
  (8,000 characters per part), keeps fenced code blocks balanced, repeats table
  headers when a table must be split, and derives the top-level plain `text` preview
  from its own parser.

Neither mode uses `markdown_text`, and a rejected block payload is never retried as
plain text. Every `chat.postMessage` and `chat.update` still carries the AST-derived
plain `text` summary for notifications, previews and reply lookup. Parts are
validated locally and hashed deterministically, then delivered from the outbox;
validation or Slack errors are recorded on the delivery instead of silently degrading.

## Workers and harnesses

`src/relay/adapters/workers/` translates each harness protocol into one neutral event
contract (`turn_start`, `turn_waiting`, `session_activity`,
`tool_execution_start/end`, `interaction_request`, `turn_settled`) consumed by the
turn application layer. The kernel does not branch on harness kind; the worker factory
selects the adapter from the configured bot binary. ACP pools share the same client
capabilities (no terminal/filesystem/elicitation), strip relay turn/platform
environment variables at spawn, and expose their own harness session id to tool
shells. Each pooled profile resolves its turn identity from harness session
environment (`PI_SESSION_ID`, `CODEX_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`,
`GROK_SESSION_ID`, `OPENCODE_SESSION_ID`) through a read-only lookup of the state
database; multiple distinct resolved targets are refused as ambiguous.

## Dependency injection and conventions

- The daemon uses an Awilix container in `CLASSIC` injection mode.
  `src/cli/composition.ts` registers process values and generic infrastructure, then
  calls `registerRelay(container, upgradeHostOverride)` from `src/relay/register.ts`.
  That single module registers every store, Slack/worker adapter, application service,
  use case and adapter provider for the context. Storage (`db`, `backupState`) and the
  upgrade host are container providers; production `createRelay` only takes `config`
  and optional UAT `overrides`; test seams live in `TestCoreDeps` and the test harness.
  Every daemon repository, service, runtime collaborator and use case is registered and
  constructed by the container once at startup. CLI query commands outside the daemon
  open the database read-only and construct their query path directly
  (`src/cli/identity.ts`).
- Application classes declare dependencies as constructor parameters whose names match
  container tokens; they receive instances directly and never get the container, never
  call `resolve`. Domain state records and pure rules are created at runtime or
  imported, not registered as beans.
- Container access stays in `composition.ts`/`register.ts` and tests. Repositories,
  services, collaborators and use cases use `asClass(...).singleton()`. Provider
  factories and cross-cutting values (`db`, `backupState`, `upgradeHost`,
  `promptStore`, settings and logging/timer adapters) use `asFunction`/`asValue`.
  `TurnService` and `LoopService` are hand-assembled `asFunction` facades over their
  use cases so their public method names stay decoupled from token names.
- Operator commands travel through `src/relay/adapters/commands/`: `DrainCommands`
  scans the file queue, `DispatchCommand` routes protocol ops, and
  `handlers/*` contain the inbound handlers. Only `src/relay/register.ts` maps op
  strings to handlers, so use cases never know wire names. `FileCommandQueue` owns
  the file protocol shared by the CLI sender and the daemon.
- Repository interfaces live in `src/relay/application/ports/`; SQLite
  implementations live in `src/relay/adapters/persistence/sqlite/`. No application or
  domain file imports `SqliteDb` or SQL; repositories map rows to domain state and
  speak ids, not SQL statements to callers.
- Ambient capabilities are imported rather than injected: time reads through
  `now()` in `src/shared/clock.ts` (tests use Bun fake timers / `setSystemTime`).
- Logging uses the shared sink in `src/shared/log.ts` (`setLog` installs the concrete
  logger in the daemon command; tests can install their own sink).
- A new product knob is a `config.json` key, never an environment variable. The one
  test-only exception remains `AGENT_RELAY_UAT_LIMITS`, parsed in `src/cli/daemon.ts`.
- A rule the kernel can enforce belongs in code; a rule that needs a guess belongs in
  the prompt.
- **One prompt, one file.**
  `src/relay/application/usecases/turns/prompts.ts` assembles; templates live in
  `src/infra/prompts/` and operators may override them under `<configDir>/prompts/`.

## Architecture direction

All new features and changes extend the single `relay` context and its DI container;
do not add new top-level bounded-context folders or ad-hoc singletons.

- **Pick the layer first.** Pure state and rules go in `src/relay/domain/<module>/`;
  orchestration goes in `src/relay/application/usecases/<module>/` and depends only on
  `ports/`; SQLite/Slack/worker/OS/file protocol code goes in
  `src/relay/adapters/`.
- **Add a feature as a vertical slice inside `relay`.** Create/move the domain state,
  port interface, action use case, adapter implementation and registration entry in
  `src/relay/register.ts`. Do not add free functions that open SQLite or construct
  collaborators directly.
- **Depend through the container.** Declare dependencies as constructor parameters
  matching Awilix tokens. Container `resolve` and `register` stay in
  `composition.ts`/`register.ts` and tests; daemon collaborators and use cases come
  from the container, while domain records and per-turn workers are created at runtime
  from imported classes/factories rather than registered as beans.
- **Respect the dependency rule.** `domain/` imports only `shared/` and domain;
  `application/` imports `domain/`, `ports/` and `shared/`; `adapters/` implement
  `ports/`; only `adapters/persistence/sqlite/` imports `SqliteDb`. Cross-module work
  goes through application use cases/services, ports, or explicit values/events.
- **Keep integrations at the boundary.** New Slack behaviour belongs under
  `src/relay/adapters/slack/` (pure rules in `model/`, protocol/I/O in the adapter
  files, actions in `usecases/`). New harness behaviour belongs under
  `src/relay/adapters/workers/` behind the worker port and factory. Kernel code must
  not branch on a platform or harness name or touch Slack client, socket or state
  internals.
- **State changes are migrations.** A new table or column belongs to one domain module
  and a numbered migration under `src/infra/sqlite/migrations/`; update the State and
  addressing section above.

## CLI

`agent-relay` exposes the new model directly:

- `turn list | cancel | restart | redeliver`
- `delivery retry <turn>`
- `schedule [--name ... --in/--at/--grace/--join]`, `schedule list`, `schedule cancel <name>`
- `loop create | list | show | update | pause | resume | delete | run`
- `round list [--loop]`
- `thread read [--channel --thread --through --bot]`
- `notice send | list | show`
- `soul list | show | set | delete | load | unload`
- `conversation status | reload`
- `restart [--wait --reason]`, `restart cancel`, `restart status`
- `serve`, `up`, `down`, `status`, `service install | uninstall | status`

Commands that need the current turn resolve it from the harness session id in the
agent's shell environment and refuse when unresolved or ambiguous. Operator commands
travel through the command queue (`src/relay/adapters/commands/drain-commands.ts`,
`src/relay/adapters/commands/dispatch-command.ts`,
`src/relay/adapters/commands/file-command-queue.ts`).

## Extension

- **Platform.** Add the integration adapter under `src/relay/adapters/`, expose only
  the narrow port interfaces the core needs in `src/relay/application/ports/`, and
  register it in `src/relay/register.ts`. Keep Slack-only code in
  `src/relay/adapters/slack/`.
- **Harness.** Register in `src/relay/adapters/workers/factory.ts` (`pi`, `grok`,
  `omp`, `codex`, `opencode`, `claude`). `workerKindFromBin` maps an unrecognized
  binary basename to `pi`; a directly requested unknown kind throws.
- **Capability.** Add its domain rules to `src/relay/domain/<module>/`, its ports to
  `src/relay/application/ports/`, its use cases to
  `src/relay/application/usecases/<module>/`, its adapter/repository to
  `src/relay/adapters/`, and register it in `src/relay/register.ts`; add a migration
  if it owns a table.
- **Limit.** A behaviour number goes in `src/shared/limits.ts` with a test.
