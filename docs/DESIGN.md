# Design

How `src/` is layered, what each area owns, and the rules that keep the design
intact. Product intent is in [`PRODUCT.md`](PRODUCT.md); threat model in
[`SECURITY.md`](SECURITY.md). The code is the source of truth — this file points
at it.

## Layers

`src/` is Clean Architecture. Dependency direction is enforced by
`test/boundaries.test.ts`:

| Layer          | May import              | Must not                                                                     |
| -------------- | ----------------------- | ---------------------------------------------------------------------------- |
| `domain/`      | (relative only)         | `application`, `adapters`, `infra`; `node:` / `bun:` / packages; `process.*` |
| `application/` | `domain`                | `adapters`, `infra`; `node:` / `bun:` / packages                             |
| `adapters/`    | `application`, `domain` | `infra`                                                                      |
| `infra/`       | `application`, `domain` | `adapters`                                                                   |

Composition lives outside the layers: `src/main.ts` (CLI entry), `src/serve.ts`
(daemon boot), `src/wire.ts` (`createCore` — the composition root).

Adapters and infra never import each other; `wire.ts` / `serve.ts` inject
collaborators across that gap.

## Module map

| Path                                                                  | Responsibility                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`                                                         | CLI process entry (shebang / installed trigger)                                                                                                                                                                                                                                                                                               |
| `src/serve.ts`                                                        | Daemon boot: instance lock, DB, platform, core, timers, Socket Mode                                                                                                                                                                                                                                                                           |
| `src/wire.ts`                                                         | Composition root: assemble use cases + infra into `createCore`                                                                                                                                                                                                                                                                                |
| `src/domain/jobs/` · `threads/` · `loops/` · `notices/` · `souls/`    | Aggregate models/entities with state transitions and pure rules                                                                                                                                                                                                                                                                               |
| `src/domain/replies.ts`                                               | All relay-authored message codes (E\* / N\*)                                                                                                                                                                                                                                                                                                  |
| `src/domain/upgrade/`                                                 | Release version comparison and upgrade target selection                                                                                                                                                                                                                                                                                       |
| `src/domain/shared/`                                                  | Chunking, time, mime, errors, hashing                                                                                                                                                                                                                                                                                                         |
| `src/application/contracts/`                                          | Consumer-owned ports and neutral data types only (`PlatformAdapter`, repositories, prompts, notices, worker deps, unit of work)                                                                                                                                                                                                               |
| `src/application/actors/`                                             | Per-key runtime ownership: `ConversationActor` (mailbox, per-actor timers), `ActorSupervisor` (the only actor map; routing, cap, idle eviction), private `ActorState` (workers, children, idle/stall timers, synthetic buffers, notes, handlers, inbounds, loop blobs), turn/worker orchestration modules feeding the state machine's effects |
| `src/application/services/`                                           | Aggregate services (`JobService`, `ThreadService`, `LoopService`, `NoticeService`, `SoulService`), `BusySupport`, prompt library                                                                                                                                                                                                              |
| `src/application/delivery/` · `schedule/` · `commands/` · `recovery/` | delivery runtime, loop runner + schedule runtime, command service, boot recovery, restart handling and automatic upgrades                                                                                                                                                                                                                     |
| `src/storage.ts`                                                      | Shared SQLite driver types used by persistence and composition                                                                                                                                                                                                                                                                                |
| `src/application/shared/limits.ts`                                    | Fixed runtime limits (not config knobs)                                                                                                                                                                                                                                                                                                       |
| `src/adapters/slack/`                                                 | Sole platform: Socket Mode, routing, hops, API, uploads, threads                                                                                                                                                                                                                                                                              |
| `src/adapters/workers/`                                               | Harness adapters (`pi` / `grok` / `omp` / `codex` / `opencode` / `claude`), shared ACP pool + omp pool, event normalization, factory, relay shim                                                                                                                                                                                                        |
| `src/adapters/persistence/`                                           | SQLite repositories, souls, prompt files, loop history                                                                                                                                                                                                                                                                                        |
| `src/adapters/cli/`                                                   | Command tree, dispatch via command queue, help                                                                                                                                                                                                                                                                                                |
| `src/adapters/service/`                                               | systemd / launchd / Windows task wrappers (exit 75)                                                                                                                                                                                                                                                                                           |
| `src/adapters/upgrade/`                                               | GitHub release lookup, package install and service refresh for automatic upgrades                                                                                                                                                                                                                                                             |
| `src/adapters/shared/`                                                | Instance lock, `/proc` start ticks, self argv                                                                                                                                                                                                                                                                                                 |
| `src/infra/config/`                                                   | Load / normalize `config.json`, path derivation                                                                                                                                                                                                                                                                                               |
| `src/infra/sqlite/`                                                   | DB open, WAL, migrations, pre-upgrade backups                                                                                                                                                                                                                                                                                                 |
| `src/infra/fs/`                                                       | Private dirs, atomic JSON, media extract, command files                                                                                                                                                                                                                                                                                       |
| `src/infra/logging/`                                                  | stderr JSON log + daily JSONL                                                                                                                                                                                                                                                                                                                 |
| `src/infra/prompts/`                                                  | Built-in prompt templates + message snippets                                                                                                                                                                                                                                                                                                  |
| `docs/`                                                               | Slack bot template, loop writing, demos, product / design / security                                                                                                                                                                                                                                                                          |
| `test/`                                                               | One `*.test.ts` per module; `test/e2e/` process-level suites                                                                                                                                                                                                                                                                                  |

## State and addressing

SQLite file `relay-slack.db` under the config dir (`PRAGMA journal_mode = WAL`)
is the single source of truth for jobs, conversations, loop rounds, and related
runtime rows. Migrations live in `src/infra/sqlite/migrations/`.

**Address a job by its SQLite row id**, not a display string.
`conversations.id` and `loop_rounds.id` are the kernel's address;
`slack-<ts>-<bot>` / `<loopId>-r<N>` are labels for logs and CLI.

Reads return independent records: there is no identity cache or save-publish side
table. Code that shares state across components reloads the record before mutating
and saves explicitly, so a stale snapshot can never silently overwrite a newer row.

## Inbound routing and hop cap

Inbound Slack events are classified in `src/adapters/slack/route.ts`. Bot→bot
handoffs in one thread share a hop budget of `MAX_RELAY_HOPS` (60,
`src/application/shared/limits.ts`). A person's message clears the budget; past
the cap the relay refuses further handoff and posts a notice. Bot authors cannot
inherit the human speaker or the single-bot fallback.

## Turn execution

A job's lifecycle lives in one pure state machine: `transitionTurn(job, event, facts)`
(`src/domain/jobs/turn-machine.ts`) returns the next record plus effects; it never
touches I/O or timers. Each conversation key routes through exactly one
`ConversationActor` (`src/application/actors/conversation-actor.ts`), whose mailbox
serializes events — inbound turns, worker results, delivery outcomes, cancel. Worker
results arrive as `worker-result` events through `ActorSupervisor.sendForJob`; effects
are executed by ports bound in `wire.ts`, and delivery terminals feed back as
`delivery-settled` / `delivery-failed` events applied inline after effects. Timers the
machine schedules (delivery retry) are armed from persisted state after each step.

Each `ConversationActor` owns its private `ActorState` (`src/application/actors/actor-state.ts`)
— live workers, child sessions, idle and stall timers, synthetic buffers, notes, handlers,
inbounds, delivery listeners, loop blobs, and running ids. `ActorSupervisor` owns the only
actor map and routes cross-key operations through it; components receive narrow per-actor
ports instead of a shared runtime bag. Workers, turn progress, steering, cancellation, and
stall/loop watchdogs live under `src/application/actors/` and read/write only their actor's
state or the repository.

Scheduled fires, loop rounds, and boot recovery do not touch the inbox directly:
they emit `start-now`, whose `drain-inbox` effect lets one owner start queued work
under the concurrency cap.

## Worker event contract and harness adapters

Harness adapters translate their native protocol into one neutral event
contract; the kernel has no harness branches and no narration threshold
(`src/application/contracts/runtime.ts`):

- **Lifecycle:** `turn_start`, `turn_waiting`.
- **Activity only:** `session_activity`, `tool_execution_start`,
  `tool_execution_end`. These feed the stall watchdog, progress receipts, and
  synthetic turn timing; they never deliver text.
- **Interaction control:** `interaction_request` (declined or handled by the
  kernel).
- **The only delivery-bearing terminal:** `turn_settled` with `{ text,
  stopReason, aborted, handled?, via?, promptId? }`. `stopReason` is normalized
  to `stop` / `length` / `error` / `rate_limit` / `aborted`; `length` logs
  `answer-truncated`, `rate_limit` ends `E3003` without an empty retry.

Adapters:

- **pi RPC** (`pi.ts`): `message_end` for a non-`toolUse` assistant message
  remembers the final text/stopReason; `toolUse` frames and
  `message_start`/`message_update`/`turn_end` become `session_activity`;
  `agent_settled` emits one `turn_settled`.
- **ACP pools** (`acp-pool.ts`, `claude.ts`, `grok.ts`, `omp-pool.ts`, `codex.ts`):
  accumulate assistant chunks per slot, clear intermediate text on tool
  boundaries, map `tool_call`/`tool_call_update` to tool events, and emit one
  `turn_settled` when the prompt is truly idle. Every profile sends the same
  `ACP_CLIENT_CAPABILITIES`: `fs.readTextFile` / `writeTextFile` false,
  `terminal` false, and no `elicitation` form/url declaration. The relay
  implements none of the ACP `terminal/*`, `fs/*`, or `elicitation/create`
  client methods, so agents do not route shell/file tools through the relay and
  standard ACP agents do not register an interactive ask tool; a custom ask
  request (Grok's `_x.ai/ask_user_question`) is still declined if it arrives.
  Profiles map native stop reasons (`stopReasonMap`) and all pooled profiles
  strip relay turn/platform identity variables at spawn; each pooled session
  resolves identity from its harness's own tool-shell session env. omp spawns
  `omp --mode acp --auto-approve` with `maxSessions = 3`, `maxAgeMs = 24h`,
  native `_session/steering`, and `session/new` / `session/load` with
  `{ cwd, mcpServers: [] }`; its local bash-executor provides `PI_SESSION_ID`. codex spawns
  `codex-acp` with no extra arguments, passes initial `configOptions` mode
  `agent-full-access` in `session/new`, and maps `max_tokens` to `length` and `cancelled` to
  `aborted`.
- **opencode** (`opencode.ts`): keeps only the final assistant text of the
  current step, discards tool-call step text, emits activity/tool frames during
  the step, and one `turn_settled` on `finishTurn`. Its shared server is
  partitioned by `botId` (passed explicitly by the worker factory, not read
  from env) and strips relay turn/platform env at spawn.
- **Pooling lifecycle:** an empty session close sends only `session/close`;
  idle recycle closes the slot, and an empty or 24h-idle pool (no running,
  prompt-busy, wake, or unexpired claim) is terminated and swept. A pool process
  exit settles every slot as an exit failure (job `E2002`); other pools and
  subsequent `session/load` recovery are unaffected.
- **CLI identity:** every harness shell exposes its own session id
  (`PI_SESSION_ID` for pi/omp, `CODEX_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`,
  `GROK_SESSION_ID`, `OPENCODE_SESSION_ID`). The CLI resolves any of those
  through the daemon-injected read-only lookup over jobs with that
  `agent_session_id` to derive the conversation or loop round plus
  channel/thread/bot. A session id spanning multiple conversations/rounds is
  refused as ambiguous; schedule logs record the resolved target and session
  env source. Relay passes no per-turn identity env to workers.

## Delivery semantics

Delivery has two categories, decided by `isConversationCategory`
(`src/domain/jobs/model.ts`): conversation, scheduled, wake, and auto-wake share
one policy; loop rounds are the other. In both, **one job turn posts at most
one terminal message** (long terminal text is still split into Slack chunks and
recorded as `job_parts`):

- **Conversation category.** The `turn_settled` text posts once; an empty turn
  is retried once; a restart resumes the turn. Consecutive native steers join
  the same job and do not deliver until its single terminal; a steer sitting at
  the settle boundary is drained into a `steer-resend` successor job instead of
  being dropped. A non-native harness (`steerMode=none`) replaces the running
  turn: the cancelled turn posts no terminal and the new turn posts once.
- **Loop round.** Posts its one terminal to the loop group under the round
  title; an empty or all-quiet round is quiet. A wake or schedule aimed at a
  loop round follows the round's rules and never falls back to the default
  channel. The successor that resumes or restarts a loop round is a loop round
  too.
- **Auto-wake / synthetic turn.** With no active job, `turn_start` opens a
  synthetic job that holds the session busy; `turn_settled` delivers its text
  once (empty text is quiet). Internal steers such as `ask-unavailable` and a
  `--join` wake ride the host turn and add no delivery of their own.

Kinds still differ in prompts, reload, and notices.

`NOOP` is a loop-round rule only (`src/application/delivery/delivery-rules.ts`):
a round whose last non-empty line is exactly `NOOP` after trimming (and light
markdown strip) is dropped whole, prose above that line included — the worker
wrote the word to mean it had nothing to report. The word anywhere else in a
body is text. Conversation-category replies are never filtered on it.

## Dependency injection and composition

Dependencies point inward and are injected explicitly. A use case depends on
narrow ports declared in `src/application/contracts/`; repository
implementations depend on SQLite and query helpers; no use case imports
`SqliteDb`, SQL, or `src/adapters/persistence/` internals.

- **Ports belong to the consumer.** A use case declares only the methods it
  calls, in its own dependency interface. Keep related persistence operations
  together in a repository port when they represent one responsibility; do not
  pass `db` through a use case into query functions.
- **Inject boundaries, not pure helpers.** Constants, pure parsing/formatting,
  and stateless rules live in `domain/` or `application/shared/` and are imported
  directly by the classes that need them. Do not turn a pure function into a
  constructor dependency just to make it testable: test the function directly,
  or call the real implementation from the class. Only side-effecting or
  replaceable boundaries (repositories, file/process/platform I/O, clocks,
  collaborators) belong in constructor dependencies. Logging is the exception:
  code calls the shared `log` sink in `src/application/shared/log.ts`, and a
  composition root or test installs the concrete implementation with `setLog`.
- **Repositories own persistence.** A repository port is implemented in
  `src/adapters/persistence/` and is constructed with `db` there. Its methods
  speak domain records and row addresses, not SQL statements or table rows.
- **Explicit saves; no auto-saving proxies.** Application code calls
  `jobs.save(job)`, `convs.save(entry)`, `loops.save(loop)`, or
  `restartRepo.save(request)` after mutating an aggregate. A repository returns
  plain records, not proxies that write on every property assignment.
- **Transactions belong to a `UnitOfWork`.** Multi-write synchronous operations
  take `UnitOfWork` (`src/application/contracts/unit-of-work.ts`) and wrap only
  SQLite work in `unitOfWork.run(...)`. Slack, worker, and file I/O stay outside
  the transaction.
- **Ports stay neutral.** `src/application/contracts/` imports only contracts and
  `domain/`; concrete services, adapters, and infra live behind interfaces
  declared there. Application modules form an acyclic graph; shared contracts
  live in `application/contracts/` rather than sibling-to-sibling imports.
  `domain/` and `application/` never call global time, timers, `Buffer`, Node
  builtins, or packages directly: clocks/timers are injected through
  `contracts/clock.ts` (`infra/time/timers.ts` is the default), byte lengths use
  `domain/shared/bytes.ts`, and `test/boundaries.test.ts` enforces the boundary.
- **Factories over class bags for orchestration slices.** Turn orchestration
  ships as `make*` factory modules; services, delivery, scheduling, and adapters
  keep injected dependency objects composed from named slices (each slice ≤12
  members) so call sites read `deps.<slice>.<port>` or closure names. No cross-object
  `.bind(`, no spread bags, no
  temporary alias variables; wire constructs every collaborator explicitly.
- **Manual composition root.** `src/wire.ts` imports concrete implementations by
  name and constructs the object graph with explicit constructor calls. It does
  not build a `services` bag or spread namespace modules into one object, and
  there is no runtime DI container: typed constructor wiring already gives
  lifetime and find-reference visibility.
- **Shrink the old service surface.** Do not add fields to `ApplicationServices`.
  When a slice moves to a class with constructor-injected ports, remove its
  functions from `ApplicationServices` and pass the narrow dependency instead.

Example — the worker runtime slice:

```text
wire.ts
  new WorkerRuntime({
    sessions: repos.workerSessions,
    workerEnv: () => workerEnvWithShim(config.configDir),
  })
    -> WorkerSessionRepository (application port)
    -> adapters/persistence/worker-sessions.ts (owns SqliteDb, queries, writes)
```

`createRepositories(db)` (`src/adapters/persistence/repositories.ts`) is the single
repository constructor; it combines jobs, conversations, loops, worker sessions,
addresses, conversations, souls, steers, prompts, history, notices, seen, meta, and
restart capabilities and exposes neither `db` nor a raw pass-through. `WorkerRuntime`
(`src/application/actors/worker-runtime.ts`) knows neither `db` nor the query modules;
`WorkerSessionRepository` (`src/application/contracts/worker-runtime.ts`) declares the
two persistence methods it needs; and the adapter implementation
(`src/adapters/persistence/worker-sessions.ts`) holds the database details.

## Conventions that keep the design intact

- **The adapter is the only place that knows Slack.** The runtime reaches it
  through `ctx` / `PlatformAdapter` (`src/application/contracts/messaging.ts`),
  never through a platform name.
- **What the relay says on its own initiative goes through the notice entry.** A
  notice posted at the channel top hands the thread to the bot that posted it.
- **One prompt, one file.** `src/application/services/prompt-library.ts` only
  assembles; a template used by more than one prompt lives in its own file under
  `src/infra/prompts/`. Operators may override sections from
  `<configDir>/prompts/` without touching the repo.
- **A rule the kernel can enforce belongs in code; a rule that needs a guess
  belongs in the prompt.**

## Extension

- **Platform.** Implement `PlatformAdapter` and wire it from `serve.ts` /
  `wire.ts`. Do not teach use cases Slack types.
- **Harness.** Register in `src/adapters/workers/factory.ts` (`pi`, `grok`,
  `omp`, `codex`, `opencode`, `claude`). Unknown kinds throw; protocol follows the
  executable's basename.
- **Prompt.** Add a single template file; raise `FIRST_TURN_PROMPT_BUDGET` in
  `test/prompts.test.ts` on purpose when the first-turn prompt must grow, and say
  why in the PR.
- **Limit.** A behaviour number that is not deployment identity goes in
  `src/application/shared/limits.ts` with a test — not in `config.json`.
