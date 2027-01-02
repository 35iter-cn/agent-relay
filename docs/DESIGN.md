# Design

How `src/` is split into bounded contexts, what each owns, and the rules that keep
the model intact. Product intent is in [`PRODUCT.md`](PRODUCT.md); threat model in
[`SECURITY.md`](SECURITY.md).

## Bounded contexts

`src/` is organised by context, not by technical layer. A context owns its model,
its SQLite tables and its service; integrations translate external protocols at
the boundary.

| Path            | Context / role                                                                                                                                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/`   | Pure helpers and neutral contracts: ids/time/bytes/chunk/mime/errors, neutral messaging values (`ReplyTarget`, `InboundDelivery`, `MediaFile`, `ProgressMark`), limits, logging sink                                                                                                             |
| `src/conversations/` | **Conversations and sessions**: `Conversation` aggregate, `ThreadRef`, harness session binding/reload/reset, thread lookup, harness-session identity lookup                                                          |
| `src/turns/`    | **Turn execution (core)**: `Turn` aggregate and state transitions, prompt assembly, per-conversation worker runtime, turn lifecycle, cancellation, steering, stall/loop health, recovery                                                                 |
| `src/delivery/` | **Delivery outbox (core)**: `Delivery` aggregate, part planning, content hash/locate, retries, media degradation, quiet/NOOP rules                                                                             |
| `src/schedules/`| **Schedules**: `Schedule` aggregate for one-shot schedule and wake triggers, due-time resolution, waiting and merging                                                                                                    |
| `src/loops/`    | **Loops**: `Loop` aggregate and round records, cron calculation, round opening, throttle/park, outcomes and failure streak                                                                                          |
| `src/notices/`  | **Notices**: relay-authored replyable status messages, `N*`/`E*` text codes, notice binding and lookup                                                                                                                  |
| `src/souls/`    | **Souls**: identity text definitions and conversation bindings                                                                                           |
| `src/workers/`  | Harness integration (ACP pools, pi/omp/codex/grok/claude/opencode runtime, worker process lifecycle, event normalization, relay shim) — the anti-corruption layer for harnesses |
| `src/slack/`    | Slack integration split into `model/` (routing, mentions, events, thread keys/messages, Markdown AST -> rich_text/table renderer and raw `markdown` block renderer, attachments), `adapters/` (Socket Mode, Web API, uploads, thread reader, membership/identity, Slack state store, status board) and action-named `usecases/` registered in `register.ts` — the anti-corruption layer for Slack                                                                                |
| `src/operations/` | **Operations**: action-named command use cases and dispatcher, restart request/lifecycle, boot recovery, service wrappers, instance lock, runtime pruning                                                                                  |
| `src/upgrades/` | **Upgrades**: version rules, automatic upgrade use case, release host adapter (`UpgradeHost`), disabled/enabled provider                                                                    |
| `src/infra/`    | Infrastructure: config, SQLite open/migrations/storage provider, filesystem, logging, built-in prompts, timers, UAT limits, meta store                                                              |
| `src/cli/`      | Entry/assembly layer: new-model command tree, IO/identity, `serve` command daemon shell (`daemon.ts`), composition root (`composition.ts`)                                               |
| `src/main.ts`   | Sole executable entry (bootstrap)                                                                                                                                                         |

Dependency direction:

- Context models and pure rules stay free of I/O. Services take side-effecting
  collaborators through constructor injection; concrete Slack transport stays in
  `src/slack/adapters/`, Slack actions in `src/slack/usecases/`, and concrete harness
  process/ACP/RPC code stays in `src/workers/`. Kernel consumers inject the Slack
  use cases and the read-only `SlackWorkspace` metadata they need instead of a
  broad platform facade, and harness interaction stays behind worker types/events.
- A context never imports another context's `store.ts`; cross-context work goes
  through the other context's exported service/catalog/use-case method or explicit
  values/events. Each table has one owning context (`src/slack/adapters/state-store.ts`
  owns `thread_speakers`, `thread_relay_hops`, `alert_mutes`, and reads notices or
  conversations only through their services).
- `src/cli/composition.ts` is the only composition root; it creates the Awilix container,
  registers infrastructure values and providers (`storage`, `slack`, `upgrades`),
  calls each context's `register.ts`, resolves the top-level services once and
  exports `createRelay`. `src/main.ts` is the sole process entry; `src/cli/main.ts`
  dispatches commands, and the `serve` command runs the daemon shell in
  `src/cli/daemon.ts`. The composition root lives at `src/cli/composition.ts` so all
  entry and assembly code stays in the outermost CLI layer.
- Naming describes meaning, not a type role: no `*Port`, `*Impl`, or `*Dto`
  suffixes. Interfaces are named for what they are (`ConversationService`,
  `DeliveryService`, `SlackWorkspace`, `WorkerFactory`, `TurnStore`). Application
  use cases are named for their action (`AcceptInbound`, `CancelTurn`,
  `SettleRound`, `CreateSchedule`, `SaveSoul`).

## State and addressing

SQLite file `relay-slack.db` under the config dir (`PRAGMA journal_mode = WAL`) is
the single source of truth. Tables belong to one context:

| Table | Owner | Notes |
| --- | --- | --- |
| `threads`, `conversations` | conversations | `(thread_id, bot_id)` unique; `active_turn_id` references the running/answered/retrying turn |
| `turns`, `turn_steers` | turns | one row per executed turn; source is `origin`, never a generic job kind |
| `deliveries`, `delivery_parts` | delivery | one outbox delivery per turn with its own state and part ledger |
| `schedules` | schedules | one-shot schedules and wake triggers; firing creates a turn |
| `loops`, `loop_rounds` | loops | loop definition and independent round records (no round hidden inside a job) |
| `notices` | notices | relay-authored status messages and their channel |
| `souls` | souls | soul definitions; conversation bindings live on `conversations.soul_id` |
| `thread_speakers`, `thread_relay_hops`, `alert_mutes` | slack | Slack routing/hop/alert state |
| `restart`, `meta` | operations/infra | single restart slot and key/value metadata |

Address records by their ids: conversations and loop rounds by numeric row id,
turns by `turn-N`, and loops by id string. `slack-<ts>-<bot>` is the Slack
inbound/routing label built in `src/slack/model/thread-key.ts` and parsed only inside Slack
integration; harness worker sessions use `conversation-<id>` from the `Conversation`
aggregate.

Migrations live in `src/infra/sqlite/migrations/`. Migration 011 is a hard-cutover
schema migration: it creates the new tables, migrates legacy jobs/loops/parts best
effort, reconciles `loops.last_round` with the highest migrated round, and drops the
legacy tables (`jobs*`, `round_history`, `conversations`, `job_receipts`,
`loop_round_stamps`). Downgrading across that migration is unsupported; reinstalling
an older version loses new-schema data. A pre-migration database backup is still
written by the existing upgrade path.

## Inbound routing and turn execution

Slack inbound events are classified in `src/slack/model/route.ts`; hop budget is
`MAX_RELAY_HOPS` (60, `src/shared/limits.ts`). A person's message clears the budget;
past the cap the relay refuses further handoff and posts a notice. Bot authors
cannot inherit the human speaker or the single-bot fallback.

A turn has a single authoritative state: `src/turns/model.ts` methods on the `Turn`
aggregate persist through `TurnStore`. The lifecycle is
`queued -> running -> answered -> done`, with `retrying`, `failed`, `cancelled`,
`interrupted` as the other outcomes. Every state write loads the live turn before
mutating and saves explicitly; modules never hold a stale snapshot across awaits.

Conversations serialize turns: at most one turn per conversation is in
`running/answered/retrying`, enforced by a partial unique index. A message that
arrives while a turn is running is steered (native harnesses) or replaces a
non-native turn; otherwise it queues behind it.

`turns` is split into small application collaborators instead of one large service:
`TurnCatalog` (aggregate persistence and queries), `TurnEvents` (drain and
`round-outcome` events), `WorkerPool` (worker handles, idle timers, event routing),
`TurnPreparer` (prompt assembly and session reset), `TurnRunner` (one turn run),
`TurnDeliveryFlow` (answer delivery, retry and finish), `TurnWatchdog` (stall and
loop health), `TurnScheduler` (queue drain), `TurnControl` (interrupt/abort),
`TurnProgress` (Agent Sessions status) and `TurnOrphanFlow` (synthetic auto-wake
turns). A settled conversation or round worker that later reports activity opens an
`auto_wake` turn in the same conversation or round thread; empty synthetic turns are
quiet. Single actions are use cases:
`AcceptInbound`, `SteerWake`, `CancelTurn`, `RestartTurn`, `RedeliverTurn`,
`StopSession`, `RecoverTurns`, `TickTurns` and `ReplyTurn`. `TurnService` is a
thin facade kept for callers and the returned `services` map.

The loop dependency is one-way: `turns` reads loop round data through
`LoopRoundCatalog`, while loops create turns through `TurnCatalog` and subscribe
to `TurnEvents`'s `round-outcome` event in `SettleRound`; `turns` never calls
`LoopService`.

## Delivery semantics

Delivery is an outbox. When a turn reaches a terminal answer, the delivery context
stores the target, content and part ledger; delivery is idempotent per part
(`message_id`, content hash, `uncertain_since` for locate-or-send) and retries with
the text or media policy (`DELIVERY_RETRY_WINDOW_MS` / `MEDIA_RETRY_WINDOW_MS` in
`src/delivery/plan.ts`). One turn posts at most one terminal message (split into
parts when long).

- **Conversation turns** deliver their terminal text as a thread reply. Empty turns
  are retried once; a turn whose delivery fails enters `retrying` until the window
  expires, then fails with `E4001` and attempts to announce it in-thread or in the
  system group.
- **Loop rounds** deliver through a notice: the first delivery posts a notice under
  the loop group with the round title; later schedule/wake or auto-wake turns
  targeting that round reply in the round's first message thread. Quiet rounds (empty
  or a trailing `NOOP` line) become state `quiet` and do not post.
- **Notices** are relay-authored, replyable status messages with their own binding
  and `N*`/`E*` code table (`src/notices/replies.ts`).

### Slack rendering

The `slackFormat` config key chooses how `ComposeSlackReply` turns outbound text into
Block Kit `blocks`:

- **`"rich_text"` (default).** The AST renderer in `src/slack/model/markdown.ts`
  emits `rich_text` sections, nested `rich_text_list` elements (`indent` 0-8,
  ordered `offset` when a list continues after a sub-list or across messages),
  `rich_text_preformatted` code blocks, `rich_text_quote`, dividers, and `table`
  blocks capped at 100 rows, 20 columns and 10,000 cell characters per table and per
  message. Distinct top-level blocks get a blank spacer line inside the `rich_text`
  block, while list items stay compact; long lists continue numbered across parts.
- **`"markdown"`.** The raw Markdown is sent as `markdown` blocks so Slack
  translates headings, lists, tables and native paragraph spacing itself. `markdown`
  blocks are messages-only and ignore `block_id`; cumulative Markdown text per payload
  is capped at 12,000 characters. The relay splits long output at block
  boundaries (8,000 characters per part), keeps fenced code blocks balanced, repeats
  table headers when a table must be split, and derives the top-level plain `text`
  preview from its own parser.

Neither mode uses `markdown_text`, and a rejected block payload is never retried as
plain text. Every `chat.postMessage` and `chat.update` still carries the AST-derived
plain `text` summary for notifications, previews and reply lookup. Parts are
validated locally and hashed deterministically, then delivered from the outbox;
validation or Slack errors are recorded on the delivery instead of silently degrading.

## Workers and harnesses

`src/workers/` translates each harness protocol into one neutral event contract
(`turn_start`, `turn_waiting`, `session_activity`, `tool_execution_start/end`,
`interaction_request`, `turn_settled`) consumed by `src/turns/`. The kernel does not
branch on harness kind; the worker factory selects the adapter from the configured
bot binary. ACP pools share the same client capabilities (no terminal/filesystem/
elicitation), strip relay turn/platform environment variables at spawn, and expose
their own harness session id to tool shells. Each pooled profile resolves its
turn identity from harness session environment (`PI_SESSION_ID`,
`CODEX_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `GROK_SESSION_ID`,
`OPENCODE_SESSION_ID`) through a read-only lookup of the state database; multiple distinct
resolved targets are refused as ambiguous.

## Dependency injection and conventions

- The daemon uses an Awilix container in `CLASSIC` injection mode. `src/cli/composition.ts`
  registers process values, integrations and shared infrastructure, then calls each
  context's `register.ts` (`conversations`, `souls`, `notices`, `delivery`, `turns`,
  `loops`, `schedules`, `slack`, `operations`, `upgrades`). Storage (`db`,
  `backupState`) and the upgrade host are container providers, and Slack adapters,
  state and use cases are registered by `registerSlack`, so production `createRelay`
  only takes `config` and optional UAT `overrides`; test seams live in `TestCoreDeps`
  and the test harness. Every daemon store, service, runtime
  collaborator and use case is registered and constructed by the container once at
  startup. CLI query commands outside the daemon open the database read-only and
  construct their query path directly (`src/cli/identity.ts`).
- Application classes declare dependencies as constructor parameters whose names
  match container tokens; they receive instances directly and never get the
  container, never call `resolve`. Aggregates/entities/value objects and pure rules
  are created at runtime or imported, not registered as beans.
- Container access stays in `composition.ts`/`register.ts` and tests. Stores,
  services, collaborators and use cases use `asClass(...).singleton()`. Provider
  factories and cross-cutting values (`db`, `backupState`, `upgradeHost`,
  `promptStore`, settings and logging/timer adapters) use `asFunction`/`asValue`.
  `TurnService` and `LoopService` are hand-assembled `asFunction` facades over their
  use cases so their public method names stay decoupled from token names.
- Operations commands are action-named use cases under
  `src/operations/usecases/commands/`, drained by `DrainCommands` and routed by
  `DispatchCommand`; only `registerOperations` maps the file protocol's `op`
  strings to use cases, so the use cases themselves do not know wire names.
  `FileCommandQueue` in `src/infra/command-queue.ts` owns the file-queue protocol
  shared by the CLI sender and the daemon. Command use cases call other contexts
  through exported use cases and catalogs, not their stores.
- Repositories own SQL: context `store.ts` files map rows to aggregate state and
  speak ids, not SQL statements to callers.
- Ambient capabilities are imported rather than injected: time reads through
  `now()` in `src/shared/clock.ts` (tests use Bun fake timers / `setSystemTime`).
- Logging uses the shared sink in `src/shared/log.ts` (`setLog` installs the
  concrete logger in the daemon command; tests can install their own sink).
- A new product knob is a `config.json` key, never an environment variable. The
  one test-only exception remains `AGENT_RELAY_UAT_LIMITS`, parsed in `src/cli/daemon.ts`.
- A rule the kernel can enforce belongs in code; a rule that needs a guess belongs
  in the prompt.
- **One prompt, one file.** `src/turns/prompts.ts` assembles; templates live in
  `src/infra/prompts/` and operators may override them under `<configDir>/prompts/`.

## Architecture direction

All new features and changes extend the bounded contexts and the DI container; do
not reintroduce the old top-level technical-layer folders (`src/domain/`,
`src/application/`, `src/adapters/`) or ad-hoc singletons.

- **Extend the owning context first.** Add behaviour as action-named use-case classes
  in the context that owns the data, register them in its `register.ts`, and route
  through the existing service/facade. Do not add free functions that open SQLite or
  construct collaborators directly.
- **New context = full slice.** When a capability does not belong to an existing
  context, create `src/<context>/` with `model.ts`, `store.ts`, service/use-case
  modules and `register.ts`; own its tables and migration; document table ownership
  and call `register<Context>(container)` from `src/cli/composition.ts`.
- **Depend through the container.** Declare dependencies as constructor parameters
  matching Awilix tokens. Container `resolve` and `register` stay in
  `composition.ts`/`register.ts` and tests; daemon services and use cases come from
  the container, while aggregates/entities/value objects and per-turn workers are
  created at runtime from imported classes/factories rather than registered as beans.
- **Cross-context contracts only.** Talk to another context through its exported
  service/catalog/use-case method or an explicit value/event. Never import another
  context's `store.ts` and never share a table between contexts.
- **Keep integrations at the boundary.** New Slack behaviour belongs under
  `src/slack/`: pure rules in `model/`, Slack protocol/I/O in `adapters/`, and an
  action-named use case in `usecases/` registered in `register.ts`. Kernel consumers
  inject the specific Slack use case or read-only workspace value they need; do not
  reintroduce a broad `ChatPlatform` facade or let kernel code touch Slack client,
  socket or state internals. New harness behaviour belongs under `src/workers/`
  behind the worker contract and factory. Kernel code must not branch on a platform
  or harness name.
- **State changes are migrations.** A new table or column belongs to one context's
  `store.ts` and a numbered migration; update the State and addressing section above.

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
agent's shell environment and refuse when unresolved or ambiguous. Operator
commands travel through the command queue (`src/operations/usecases/drain-commands.ts`,
  `src/operations/usecases/dispatch-command.ts`, and `src/infra/command-queue.ts`).

## Extension

- **Platform.** Add a new integration context with its own `model/`, `adapters/`,
  action-named `usecases/` and `register.ts`, and wire that registration in
  `src/cli/composition.ts`; kernel consumers inject only the narrow use cases and
  read-only values they need rather than a single platform facade. Keep Slack-only
  code in `src/slack/`.
- **Harness.** Register in `src/workers/factory.ts` (`pi`, `grok`, `omp`, `codex`,
  `opencode`, `claude`). `workerKindFromBin` maps an unrecognized binary basename to
  `pi`; a directly requested unknown kind throws.
- **Context.** Add its model/store/service folder, a `register.ts` for its stores,
  services and use cases, table-owned migration, and wire the `register.ts` call
  (plus any new cross-context value) in `src/cli/composition.ts`; do not share tables
  across contexts.
- **Limit.** A behaviour number goes in `src/shared/limits.ts` with a test.
