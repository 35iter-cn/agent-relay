# UAT cases

Real Slack + real daemon acceptance cases. These cover behaviour that local
gates (`bun run test`, `bun run e2e`) cannot: real Slack event shapes, threaded
delivery, reactions, notice threads, and real harness processes.

Execution environment, bot identities, channels, credentials, install commands
and run records live outside this repository. The rule for where UAT runs is in
[`AGENTS.md`](../AGENTS.md) § Live verification: a separate relay install with
its own bots and workspace, never the local daemon serving the current session.

## Running UAT

- Each case has a stable id `U-<group><n>`; never renumber or reuse an id.
- Run the cases on the commit under test and record its sha with the result.
- Tiers:
  - **S** (smoke, about 15 minutes): run when a change touches core modules and
    before merge.
  - **F** (full): run for risky modules, schema changes, upgrades and releases.
  - Always run the S rows plus the F groups mapped in
    [Change → required cases](#change--required-cases).
- Verdict per case: `PASS` / `FAIL` / `NOT COVERED` (with reason). A case that
  was not exercised is never reported as passed.
- Evidence per case: Slack message `ts`, job id, database row (`jobs`,
  `notices`, `job_parts`, `loop_rounds`), log event names, process pids, and a
  screenshot for UI-visible surfaces. For `U-K` cases also quote the actual
  prompt text delivered to the harness (from the harness session file/transcript
  or daemon log), with optional/empty sections shown explicitly.
- UAT never edits code. A failure is reported, then fixed separately with a
  `TC-` regression test and an added or updated U case here.
- Every bug fix observable in a real Slack/daemon flow adds or extends a case
  in this file next to its `TC-` test; internal-only defects stay `TC-`-only.
  Prefer extending an existing case; add a new `U-` id only for a new scenario.
- Tier a new case S only when it guards a core flow or high-risk path that must
  run before merge; otherwise use F.
- Clean up artifacts created by the run: loops and their prompt directories,
  schedules, temporary threads and files.
- Time-based cases: on a UAT daemon only, start it with
  `AGENT_RELAY_UAT_LIMITS=key=ms,key=ms` to shorten named limits from
  `src/application/shared/limits.ts` (for example
  `workerIdleMs=120000,reloadIdleMs=60000,stallMs=30000,tickMs=2000`). Keys:
  `workerIdleMs`, `reloadIdleMs`, `syntheticSettleMs`, `syntheticToolMaxMs`,
  `stallMs`, `toolStallMs`, `stallCheckMs`, `firstFrameMs`, `loopNoticeMs`,
  `loopRenoticeMs`, `loopParkMs`, `loopThrottleMs`, `threadRetentionMs`,
  `tickMs`, `restartWaitMs`, `restartSettleMs`, `deliveryRetryMs`. Unknown
  keys or non-positive values refuse to start; active overrides are logged as
  `uat-limits active`. Never set it on a production daemon.

Below, "bot" means any configured bot with the matching harness; harness names
are product harnesses (`pi`, `claude`, `omp`, `grok`, `opencode`).

## A. Harness basics

| Case                                | Tier | Steps                                                                                      | Observable assertion                                                                                                                                                                     |
| ----------------------------------- | ---- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U-A1 Echo per harness               | S    | In a channel, @ each configured harness bot with a request to echo a unique token.         | Reply appears in that message's thread, authored by the correct bot, with the exact token; no duplicate or cross-thread replies; job `done`.                                             |
| U-A2 Identity and progress reaction | S    | While a slow turn runs, watch the triggering message; return after the answer.             | Bot avatar is the configured one; the bot's own emoji reaction appears on the triggering message during the turn and is removed after the answer; no reaction warning events in the log. |
| U-A3 Real tool call                 | S    | Ask one harness to run a shell command (for example `echo <token>`) and report the output. | Tool output token appears in the answer; adapter tool path works.                                                                                                                        |

## B. Routing and multi-bot handoff

| Case                    | Tier | Steps                                                                                                                               | Observable assertion                                                                                                                   |
| ----------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| U-B1 Explicit mention   | S    | In a channel with several bots present, @ one bot.                                                                                  | Only that bot replies in the thread; other bots stay idle.                                                                             |
| U-B2 Bot-to-bot handoff | S    | In a channel, @ bot A and ask it to hand a task (with a real body, @-mentioning bot B) to bot B.                                    | Only A starts first; B answers after the handoff in the same thread; both jobs `done`; each keeps its own session; no duplicate reply. |
| U-B3 Handoff budget     | F    | Let bots hand work back and forth without a human message until the cap is exceeded.                                                | Bots cannot keep the thread alive indefinitely; past the cap further handoffs are refused and the thread is told once.                 |
| U-B4 Bare reply routing | S    | In a thread a bot has answered in, send a human reply without @.                                                                    | Reply routes to the thread's speaker bot; the human message resets the bot-to-bot hop budget.                                          |
| U-B5 Channel isolation  | F    | @ a configured bot that is not in the channel; also test a channel where exactly one configured bot is present with a bare message. | Unjoined bot wakes nobody; single-bot fallback wakes the only present bot.                                                             |

## C. Turn lifecycle: cancel, stop, restart recovery

| Case                                        | Tier | Steps                                                                                                                                                              | Observable assertion                                                                                                                                                                              |
| ------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U-C1 Cancel while running                   | S    | Start a long turn, then cancel the job while it is running.                                                                                                        | Relay stays running with the same pid; job ends cancelled; cancel feedback appears in the thread; sibling sessions and later messages still work.                                                 |
| U-C2 Cancel during initialize / first frame | S    | Catch a turn before its first frame (accepted/dispatch/waiting with no turn start), then cancel.                                                                   | No zero or negative pid kill is issued; no later prompt is sent for the cancelled session; turn ends cancelled; relay pid unchanged; later messages work.                                         |
| U-C3 Graceful restart                       | S    | With no active job, request restart; then repeat while a turn is active.                                                                                           | Idle: `restart-done` recorded, pid changes, status running, every bot online and answering. Active: running turn is allowed to finish or settle; its reply is not lost; restart then completes.   |
| U-C4 Conversation reload                    | F    | Trigger a conversation reload, or with `reloadIdleMs` shortened wait past the idle threshold, then send the next message in that thread.                           | Next turn starts a fresh session (`session-reset` recorded, `reason` matches reset/idle) and still answers correctly.                                                                             |
| U-C5 Session continuation                   | S    | Send two consecutive messages in one bot thread.                                                                                                                   | Second turn reuses the session (`dispatch full:false`), not a cold start.                                                                                                                         |
| U-C6 Idle worker recycling                  | F    | With `workerIdleMs` shortened, open one session, let it sit past the threshold with no active job, then send a new message.                                        | The idle worker is closed and its process exits; the next message starts a fresh worker and answers; no orphan process remains.                                                                   |
| U-C7 Interject during a running turn        | S    | Send a long prompt to a pooled harness (for example grok), then send a follow-up in the same thread while it runs; let the cancelled turn and the new turn settle. | The old turn ends cancelled/interrupted; the follow-up gets a normal answer (not E3001); no reply is lost or doubled; the late RPC response of the cancelled prompt does not settle the new turn. |

## D. Loop and round notices

| Case                               | Tier | Steps                                                                                                                                            | Observable assertion                                                                                                                                                                                                                        |
| ---------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U-D1 Loop round                    | S    | Create a loop with a short cron and a bot owner, then start a round.                                                                             | Round result is posted in the loop group as a bot-owned notice with loop id, title and round number; loop log outcome `ok`.                                                                                                                 |
| U-D2 Human reply in a round thread | S    | In that round's thread, send a bare human reply with a unique token, then a follow-up message.                                                   | Bare reply routes to the loop's bot, reply lands in the same thread, job is linked to the notice (`noticeId` / notice-root key), no other bot wakes; follow-up continues the same session; the next loop round posts as its own new thread. |
| U-D3 Reply while a round runs      | F    | With a round in flight, send a bare human reply in that round's thread.                                                                          | The reply steers/interjects the running turn (`notice-steer` in log) instead of queueing a stalled second job.                                                                                                                              |
| U-D4 Loop health notices           | F    | Exhaust the loop failure streak; exceed the hourly round limit; with `loopNoticeMs` shortened let a round run past the running-notice threshold. | Pause notice, throttle notice and running notice are posted to the system group with the expected codes.                                                                                                                                    |

## E. Schedule

| Case                        | Tier | Steps                                                                                    | Observable assertion                                                                                                                                |
| --------------------------- | ---- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| U-E1 One-shot schedule      | S    | Schedule a delayed wake from/for a thread or channel.                                    | Fires at the due time, posts in the originating thread/channel from the right bot, job-due event recorded; prompt carries scheduled tags and brief. |
| U-E2 Cross-restart schedule | F    | Schedule a wake, restart the relay before it is due, then reply in the triggered thread. | Still fires once after restart with `lateMs` recorded; human bare reply in the trigger thread reaches the bot and continues the session.            |

## F. Notices

| Case                          | Tier | Steps                                                                                                                                                                                                                                                                                      | Observable assertion                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U-F1 Stall notice and reply   | S    | With `stallMs` / `stallCheckMs` shortened (or a long silent command), make a bot turn go silent past the stall threshold, then bare-reply in the notice thread while that stalled job is still running, and send one follow-up in the same notice thread while the reply's job is running. | `N3001` notice appears in the system group with the owning bot; the notice row has that `bot_id`; the bare reply routes to that bot, creates its own reply job on the notice thread, and links that job to the notice; the reply lands in the notice thread; the follow-up steers that running reply job (`job_steers` queued then consumed when it settles), not deadlocks; the original stalled job is not expected to receive the notice-thread reply as a steer. |
| U-F2 Restart / boot notices   | F    | Restart the relay (and reboot where available).                                                                                                                                                                                                                                            | `N1002` / `N1001` notices appear in the system group as expected; a root notice without an owning bot does not seed thread ownership and a bare reply in its thread wakes nobody.                                                                                                                                                                                                                                                                                    |
| U-F3 Long-running loop notice | F    | With `loopNoticeMs` (and `loopRenoticeMs` / `loopParkMs`) shortened, let a loop round outlive the running-notice threshold.                                                                                                                                                                | `N3002` appears; reminder interval and park ceiling behave as configured.                                                                                                                                                                                                                                                                                                                                                                                            |
| U-F4 Backlog notice           | F    | Push queued jobs past the backlog circuit breaker.                                                                                                                                                                                                                                         | `N4001` posted once to the system group; the excess message is dropped. Hard to trigger naturally; may be NOT COVERED with reason.                                                                                                                                                                                                                                                                                                                                   |

## G. Delivery

| Case                                 | Tier | Steps                                                                          | Observable assertion                                                                                                    |
| ------------------------------------ | ---- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| U-G1 Long / chunked reply            | S    | Ask a bot for an answer longer than the chunk limit.                           | Chunks appear in the thread in order with no truncation; job `done`.                                                    |
| U-G2 Outbound media                  | S    | Ask a bot to produce a local image and reference it in the reply's media line. | The image appears in the thread; no `delivery-degraded` / `E4001`.                                                      |
| U-G3 Delivery retry                  | F    | Simulate a transient platform failure during delivery.                         | Retry backoff runs and delivery succeeds once; logs show retry and eventual answer-sent.                                |
| U-G4 Permanent delivery failure      | F    | Make delivery fail permanently (for example missing media file).               | Degraded error is surfaced; no duplicate delivery of earlier segments.                                                  |
| U-G5 Streamed delivery records parts | S    | Send a normal streamed reply, then inspect the job row / `job_parts`.          | Reply lands in the thread; `job_parts` contains one row per delivered message with `message_id` and `hash`; job `done`. |

## H. Persistence and migrations

| Case                  | Tier | Steps                                                                                       | Observable assertion                                                                                                                                                                    |
| --------------------- | ---- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U-H1 Upgrade install  | S    | Install the new commit over an existing state DB and start the relay.                       | Service starts; `user_version` reaches the expected number; `foreign_key_check` returns no rows; key table counts match the pre-upgrade baseline; no legacy JSON state file; CLI works. |
| U-H2 Restart recovery | F    | Restart with queued, running and scheduled jobs present, including pooled harness sessions. | Unfinished work recovers per boot rules; no duplicate deliveries; orphan worker processes are handled as designed.                                                                      |

## I. CLI surface

| Case                  | Tier | Steps                                                                                                   | Observable assertion                                                                                                |
| --------------------- | ---- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| U-I1 Command parity   | F    | Run the read-only / diagnostic command set against the upgraded install.                                | Exit codes and output shape match the baseline; diffs contain only dynamic fields (next-run time, pid, request id). |
| U-I2 Config rejection | F    | Start the daemon with an invalid config (for example a token-less bot) in a throwaway config directory. | Nonzero exit with clear bad-config error; the live daemon and its pid are untouched.                                |

## J. Service and install

| Case                   | Tier | Steps                                                                            | Observable assertion                                                                                                        |
| ---------------------- | ---- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| U-J1 Service lifecycle | F    | Install the service trigger, start the daemon, then request a restart (exit 75). | Trigger is installed and active; status reports running; the supervisor brings the daemon back after the restart exit code. |

## K. Prompt assembly

Capture the prompt text actually handed to the harness in each scenario. The
expected block order below is the contract; optional blocks are absent, never
empty tags or unresolved placeholders.

| Case                                    | Tier | Steps                                                                                                                                  | Observable assertion                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| U-K1 Fresh conversation prompt          | S    | In a channel, @ a bot with a fresh conversation (and a soul assigned where supported), with and without an attachment.                 | Prompt contains, in order: `<soul>` (only when a soul is assigned) → `<message>` → `<developer kind="identity">` → `<developer kind="delivery">` → `<developer kind="conversation">`. `sender`, `ts`, `content` match the triggering message; empty `<attachments>` is omitted; identity `username`/`user_id`/`workspace`/`channel`/`thread` and the `thread_read` arguments match the real context; no `{{…}}` remains. |
| U-K2 Warm continuation prompt           | S    | Send a second message in the same bot thread (session reused).                                                                         | Prompt is the single `<message>` block for the new message; identity/delivery/conversation/soul blocks are not repeated; `ts`, `content` and `sender` match the follow-up; no stale values from the first turn.                                                                                                                                                                                                          |
| U-K3 Reset / idle reload prompt         | F    | Trigger a conversation reload (`conversation reload`) or wait past `reloadIdleMs`, then send the next message.                         | Prompt order is `<message>` → `<developer kind="reload">` → `<developer kind="identity">` → `<developer kind="delivery">` → `<developer kind="conversation">`; the reload note names the expected reason and does not print an empty previous session id; no `{{…}}` remains.                                                                                                                                            |
| U-K4 Notice-thread reply prompt         | S    | Bare-reply in a bot-owned notice thread (`N3001`/`N3002`/loop notice), then also bare-reply in a botless `N1002` root notice thread.   | Bot-owned: prompt order is `<message>` → `<developer kind="notice">` → reload (if any) → identity → delivery → conversation; `notice_id` is the numeric notice primary key without `ntc-` and matches the reply job's `notice_id`. Botless: no job and no harness prompt is produced.                                                                                                                                    |
| U-K5 Loop round prompt                  | S    | Run a loop round (including a round after a resume/park where the loop resumes).                                                       | Prompt contains `relay-loop` (`loop:` label, `round:`, `last:`, `prompt:` path) → `<developer kind="loop-delivery">` → `<developer kind="delivery">`; `prompt:` points to the loop's readable prompt file; a resumed round records its actual shape (message-only vs full loop block) and matches the assertion above when full. No `{{…}}` remains.                                                                     |
| U-K6 Schedule / wake prompt             | S    | Fire a one-shot schedule, a delayed schedule across restart, and a `--join` wake while its conversation is already running.            | Schedule prompt is `<message kind="…">` with `name`, `at`, `late` and `brief` for the present fields only (empty optional tags omitted); `kind` matches scheduled/wake. A `--join` wake delivered as a steer records its actual prompt shape and includes the scheduled/wake context without losing the wake brief or leaving placeholder text.                                                                          |
| U-K7 Mid-turn steer prompt              | S    | Send a follow-up while a healthy turn is running (U-C7), and a bare reply in a notice thread whose reply job is running (U-D3 / U-F1). | Steered prompt is `<message>` followed by `<developer kind="steer">` (not bare text, not a duplicated message block); `sender`/`content`/`ts` match the follow-up; no `{{…}}` remains; the steer recorded in `job_steers` matches the delivered prompt and is consumed when the turn settles.                                                                                                                            |
| U-K8 Restart / retry / fallback prompts | F    | Interrupt a turn with a restart, then exercise empty-answer retry and the ask-unavailable fallback where reachable.                    | Restart continuation appends `<developer kind="restart">` after the turn's own prompt without overwriting it; empty-retry (`empty-retry.md`) and ask-unavailable (`ask-unavailable.md`) notes are delivered as standalone complete blocks with no stale prompt text or unresolved placeholders.                                                                                                                          |

## L. Observability and idle survival

| Case                     | Tier | Steps                                                                                                               | Observable assertion                                                                                                                                                                                                                                                                                |
| ------------------------ | ---- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U-L1 Detail log on disk  | S    | Run the daemon through at least one socket connect (restart or fresh install), then list `<configDir>/logs/slack/`. | `daemon-<day>.jsonl` sits beside the event file and grows while the daemon runs; each line is JSON with `ts`, `level`, `msg` and carries recent lifecycle lines (`hello`, `socket-hello`, heartbeats); entries older than 72 hours are pruned like the event logs. No supervisor change was needed. |
| U-L2 Idle drain survival | F    | Leave an installed daemon fully idle — no jobs, pools recycled — across at least one socket-refresh window.         | The pid stays unchanged through the window with no supervisor relaunch; if a drain happened, the events file records `loop-drained` and the detail log carries the matching warn line; the daemon still answers a message afterwards.                                                               |

## Change → required cases

Run the smoke (S) rows plus the groups below for the touched area.

| Changed area                                                                                                                                          | Required cases                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Slack routing, threads, mentions, membership (`src/adapters/slack/route.ts`, `threads.ts`, `mentions.ts`, `membership.ts`)                            | B1–B5, F1                               |
| Inbound, steering, turn lifecycle (`src/application/actors/inbound-*`, `src/application/actors/turn-*`)                                               | C1–C7, B4, F1                           |
| Worker adapters and pools (`src/adapters/workers/*`, `worker-*` use cases)                                                                            | A1–A3, C1–C2, C5–C7, H2                 |
| Loop (`src/application/schedule/loop-*`, loop delivery path)                                                                                          | D1–D4, F3                               |
| Schedule (`src/application/schedule/schedule-*`)                                                                                                      | E1–E2                                   |
| Notices (`services/notice.ts`, notice target/notify, `actors/turn-stall-watch.ts`, `recovery/boot-recover.ts`, `recovery/restart-handle.ts`)          | F1–F4, D2                               |
| Delivery, uploads, presenter, chunking                                                                                                                | G1–G4                                   |
| SQLite schema, migrations, repositories (`src/infra/sqlite/*`, `src/adapters/persistence/*`)                                                          | H1–H2 and a real upgrade install        |
| CLI (`src/adapters/cli/*`, `src/main.ts`, `src/serve.ts` command path)                                                                                | I1–I2                                   |
| Service wrappers and boot (`src/adapters/service/*`, `src/serve.ts`)                                                                                  | C3, H2, J1, L1–L2                       |
| Prompt assembly (`src/application/services/prompt-library.ts`, `src/application/actors/turn-prompt.ts`, prompt templates under `src/infra/prompts/*`) | K1–K8 plus the affected scenario groups |

## Run record template

```text
Commit: <sha>
Install: fresh | upgrade from <sha>
Tier: smoke | full
Result: <U-id> PASS/FAIL/NOT COVERED — evidence (ts, job id, db row, log event, pid)
Cleanup: loops deleted, schedules cancelled, temp threads/files removed
```
