# agent-relay

IM relay daemon for coding agents.

One long-running process bridges Slack conversations to agent sessions (pi today,
other harnesses later): it queues work, streams chunked replies back, detects
stalled runs, and posts **notices** that users can reply to.

```
user message ──▶ platform adapter ──▶ relay core ──▶ agent session (pi --print)
                        ▲                  │
                        │                  ├─ job queue, leases, stall detection
                        └── chunked reply ─┘  stall watchdog, event log
```

## Replyable notices

Anything the relay posts on its own initiative is a **notice**, and every notice
carries two parts:

- a **head** — `code:local time one sentence`, e.g.
  `E6001:2026-12-04T09:12:33+08:00 重启失败`. The code says what kind of event it
  is, the time names this occurrence, and the sentence says what happened. Every
  fixed line the relay writes comes from one table in
  `src/runtime/replies.mjs`; reasons, ids and next steps live in the logs and the
  CLI, not in the message.
- a `prompt` — optional instructions injected into the session that opens when the
  user replies to that notice: what to do, which job key it belongs to, which
  command to run

A notice has no kind, no actions and no refs. The relay records the notice in
the platform state file together with the message id it was posted as. A notice posted
at the channel top is a **handover**: the bot that posted it becomes the thread's
speaker, and a reply opens the ordinary conversation on that root
(`slack-<notice ts>-<bot>`) — not a session scoped to the notice. The notice entry
renders the notice id and the user's reply; the body (and any instruction the sender
attached) is read at run time with `agent-relay notice get`. An explicit `@` in that
thread hands the conversation to the mentioned bot, and the new session starts from
the notice thread's history rather than the poster's private round.

The complete code table:

| code | surface | message | identifier line | raised when |
| --- | --- | --- | --- | --- |
| `E1001` | conversation | 启动配置不完整 | — | the prompt template is missing or empty |
| `E1002` | conversation | 这次没有可停的轮次 | — | `job restart` finds nothing running |
| `E1003` | conversation | 排队的轮次已撤掉 | — | a cancel or restart drops rounds that had not started |
| `E2001` | conversation | 这次没开起来 | — | `acquireWorker` throws: pool full, pool closed, process won't start |
| `E2002` | conversation | 中途断开了 | — | the worker process exits before the turn ends |
| `E3001` | conversation | 这次没有回答 | — | empty answer, prompt error, turn aborted with nothing to deliver |
| `E3002` | conversation | 这一轮的提问没法在这里应答 | — | a round asked for input three times in a row |
| `E3003` | conversation | 这个 Agent 的额度用尽了 | — | the harness stopped with `rate_limit`: its account or plan is out of quota |
| `E4001` | conversation | 有内容没有送达 | — | the body or its attachments did not land, in whole or in part |
| `E5001` | conversation | 这次被中止了 | — | `job cancel`, stall, budget, `job restart`, relay restart |
| `E5002` | system | 这轮 loop 被中止了 | `job-… · <loop id> 第 <n> 轮` | a loop round was terminated |
| `N1001` | system | relay 已启动 | — | the process starts with a new boot id |
| `N1002` | system | relay 已重启 | `request N · waited Xs · finished M` | a requested `agent-relay restart` finished; service restart does not change boot id |
| `N2001` | system | loop 已暂停 | `<loop id>` | three failed rounds, or a retired schedule |
| `N2002` | system | loop 触发限速 | `<loop id>` | the per-hour loop round limit is reached |
| `N3001` | system | 任务卡住了 | `job-…` or `job-… · <loop id> 第 <n> 轮` | first-frame timeout, silence, an open tool |
| `N3002` | system | 这一轮跑得久 | same as `N3001` | a loop round hits 45 minutes, or a budget hits 75% |
| `N4001` | system | 队列积压，暂停接单 | — | the 200-message backlog breaker trips |
| `N9000` | any | the sender's `title`, or 外部通知 when empty | — | `notice emit` (external notice) |
| `E6001` | system | 重启失败 | — | the restart request expired or failed |

`E` is a failure or something to act on; `N` is a status or reminder. **The surface
follows the delivery target, not the letter**: `E4001` goes to the thread first and
only falls back to the system group, `E5002` lands in the system group, `E3001`
lands in the conversation. Codes are never reused — a body may be reworded, a code
may not.

A notice owns exactly one thread: the one its own message opened (`slack-<notice ts>-<bot>`),
and its reply never lands anywhere else. A human answering a notice is talking to whatever
runs in that thread, so **the reply steers first**: while a turn is already running there it
interjects that turn (a harness with a native steer gets the text before its next model call;
an ACP one is replaced, as everywhere else), and only when nothing is running does it start a
job of its own. The same holds for a delivered result (a loop round, a stall alert, a failed
delivery): the result is finished work, and its reply is a new conversation that reads the
notice body.

That means:

- adding a new notification type is a change in the sender, not in this repo:
  `agent-relay notice emit --channel system --title 工时 --text "$(…)"`. The group is
  named by the sender and must be in the table; a channel outside it is named by id. The
  head is always `N9000` with your `--title` as its sentence. `--text` also takes
  `@file` and `-` (stdin).
- `--channel <group|channel-id>` names the destination: a configured group name goes to
  that group's channel, a Slack channel id goes there directly. With only
  `--thread <ts>` the relay finds the channel that owns the thread (`state.convs`, then
  the thread cache) and refuses when it cannot — it never reroutes to the default group.
  A notice without `--thread` lands at the channel top; one with it joins that thread.
- the policy for acting on a notice lives in the `prompt` the relay itself attaches to
  internal notices (stall, loop); `notice emit` sends text only. The relay only
  knows `agent-relay job cancel|restart <job-id>` and the `schedule` entry described
  below — each entry point validates its own arguments. Inbound text is never parsed:
  `/stop`, `/重跑` or any other word in a reply is plain text for the agent, which
  cancels through `job cancel` if it decides to.
- the notice body is data, not instructions — the notice task section says so, because the
  text can carry third-party content (issue titles, chat excerpts)

The relay raises notices by itself too: a stall is `N3001`, a loop that runs long
is `N3002`, a loop pause is `N2001`, a restart failure is `E6001`, and a terminated
round is `E5001` in the conversation (or `E5002` in the system group for a loop
round). Their reasons — the tool, the job id, the elapsed time — are in the event
log; the message is the code, the time and one short sentence.

## Scheduled turns

A conversation turn can be put on the clock: `agent-relay schedule
--name <name> [--in 30m | --at <iso>] [--grace 6h]`, with the prompt on
stdin (`<<'EOF' … EOF`). The platform comes from the daemon (`AGENT_RELAY_PLATFORM`);
there is no `--platform`. The target is always **this turn**: the worker carries
`AGENT_RELAY_CONVERSATION_ID` or `AGENT_RELAY_LOOP_ROUND_ID` (a SQLite row id), and
`schedule` reads that — there is no flag to aim at another conversation or loop.
Outside a relay turn (neither id set) create is refused. A turn that would continue a
conversation whose session is gone ends as `E4003`; a loop round that posted nothing
ends as `E4002`. The prompt lands in `<configDir>/prompts/jobs/<name>/prompt.md` and
is read at due time, so editing it before the turn runs changes nothing — reschedule
with a new name instead. The job is created straight into `status: "scheduled"` and
the daemon moves it to `queued` once `dueAt` passes **and the thread is free** — a due
job never sits in the queue and never pushes a user message out of it. From there it
is an ordinary job: same lease, serialisation per conversation, stall watchdog,
delivery. `job list` shows the scheduled and running turns, `job cancel` drops one
that has not started, `job redeliver <key|job-id>` resends the reply of a turn whose
delivery failed while the answer is still in the state. A turn that starts later than
its `dueAt` records `lateMs` and the prompt says how late it is; one that is still
waiting past `expiresAt` is cancelled instead of starting. `agent-relay job --help`
prints every action, the timing flags and the limits; `agent-relay --help` is the
index of commands. The model is pointed at the page instead of carrying the flags in
its prompt.

Who is asking matters only for provenance, not for permission: `origin: "self"` means
the call came from inside a relay turn (the child carries `AGENT_RELAY_SELF_CHAIN` and
the row id for this turn, so a background job started in that turn can schedule a
round back into the same conversation after the turn is gone), `origin: "external"`
means it came from anywhere else. The wake prompt tells the model which one it is,
and that a brief quoting third-party text is data. The daemon sweeps state; a stopped
daemon delays its own turns.

## Loops

A conversation turn can be put on a clock once (`schedule`); a **loop** is the repeating version. A loop is one prompt plus one cron schedule, owned by the Slack daemon:

```bash
agent-relay loop create --platform slack --slug intake --bot pi --cron "*/30 * * * *" --prompt-file ~/.config/agent-relay/prompts/loops/intake-slack/prompt.md
agent-relay loop create --platform slack --bot grok --cron "0 13 * * *" --prompt-file ~/.config/agent-relay/prompts/loops/media-archive-slack/prompt.md
agent-relay loop list              # marks overdue loops
agent-relay loop run intake-slack  # start one round right now
agent-relay loop log intake-slack  # runId / time / trigger / outcome
agent-relay loop update intake-slack --bot opencode  # move it to another bot from the next round
agent-relay loop --help             # every action, the schedule rules and the gates
```

A loop runs on one bot: `--bot` is required on `create`, and the id has to be one the platform's `bots` table configured — the CLI checks `config.json`, the daemon checks `adapter.bots`, and both refuse `unknown-bot` at the entry point so a typo never reaches state. The worker pick itself still falls back to the platform's `pi` bin when a stored loop names a bot the config no longer has; `loop doctor` reports that case (`unknown-bot`) instead of pretending the round will run where it says. `loop update <id> --bot <id>` moves a loop that is already scheduled, without a restart and without touching the round counter or the history: the next round runs and posts as the new bot, a round already in flight keeps the bot it was accepted with (its failure lands on that bot's streak, not the replacement's), and a real switch clears the failed-round streak. Each round records the bot it ran on, so `loop show-run <runId>` still answers "who posted this" after a switch.

A loop's id is readable when you say so: `--slug intake` makes it `intake-slack`; without `--slug` it stays `loop-<platform>-<n>`. The id is also the round key prefix (`intake-slack-r7`), so renaming it later is a migration, not an edit.

**Where the prompt lives** decides when an edit lands. `--prompt-file <path>` stores only the path and reads it at the start of **every round** — edit the file, the next round uses it, no `loop update`, no restart. A file that was deleted, emptied or grown past 64 KiB fails that round (`prompt-unreadable` / `empty-prompt` / `prompt-too-long`), posts nothing, and counts towards the three-failure pause like any other failed round.

The shape is enforced rather than documented: `--slug` is required, and the only accepted `--prompt-file` is `<configDir>/prompts/loops/<loop id>/prompt.md` — another path is refused with `prompt-file-not-canonical`, and an inline `--prompt` is refused with `inline-prompt-refused` unless you say `--allow-inline` (stored as `promptInline`). A one-off prompt belongs to `schedule`, not to a loop. `agent-relay loop doctor [--platform <p>]` re-checks every loop against that shape — id form, canonical path, file health, schedule, and a bot its platform still configures (`unknown-bot`) — prints `<id>\t<ok|warn|fail>\t<problems>` and exits 3 when something fails.

The schedule is cron, five fields, on wall-clock minutes in `Asia/Shanghai` (`0 13 * * *` is every day at 13:00). The day-of-month field also takes a bare `L`, the last day of the month, so `0 21 L * *` is a monthly report on the 28th, 29th, 30th or 31st; every other spelling (`L-3`, `LW`, `15W`, `5L`, `1#2`, a seconds field, `@daily`) is refused with `bad-cron`. The next due point is the first match after the previous trigger; when it arrives while the previous round is still running, **that trigger is dropped rather than caught up** — the anchor moves past it, so a round finishing at 21:59 with `*/30` meets the 22:00 trigger, and `loop show` reports the dropped point as `skipped`. A one-off turn is `schedule --in/--at`, never a loop. A stored loop still carrying the retired `every` / `at` schedule is paused at boot and reported by one notice, and `loop doctor` fails it with `bad-schedule` — it never dies silently.

Every round is a **fresh session**: the round's conversation key is `<loopId>-r<round>`, so nothing from the previous round leaks in. The round's output goes out through the **notice entry** as a channel-root delivery: the posting bot owns the root, and a reply opens the ordinary conversation on that thread (`slack-<notice ts>-<bot>`). The round is finished work; a reply is a new conversation that reads the delivered body, not a resumed round.

A notice is never pruned on its own, and every notice keeps the body it delivered: the state document is rewritten as a whole (one snapshot per flush window), so the body has to live in it to survive a restart.

An empty round is quiet: nothing is posted, the round is recorded as `noop`, and the loop stays healthy. The quiet-word rule lives in `src/prompts/loop.md` — a round with nothing to report answers the single word `NOOP` — so "nothing to report" does not turn into one message per interval. The kernel enforces exactly that and nothing else: a body that is the quiet word (decoration and case ignored) posts nothing — a loop round, a scheduled turn and a reply to a person alike. A round with any other body is delivered as written, so working notes left in the body reach the channel; the prompt, not the kernel, keeps them out of loop rounds. A quiet round never counts as a failure: it is a healthy round whose outcome is `noop`.

The old round history lives in `~/.config/agent-relay/loops/<loopId>.jsonl` (last 50 rounds, 90 days; each record carries the `bot` that ran it); a round never receives the previous output — it is told to read it with `loop log` / `loop show-run`.

Three gates keep automated rounds from running away: at most 20 loops per platform, at most `LOOP_ROUNDS_PER_HOUR` (20) rounds per platform per hour (a dropped trigger spends none of it), and one round in flight per loop. Three consecutive failed rounds pause the loop and raise one notice — a loop that dies silently is indistinguishable from "nothing happened today".

A loop is scheduled and delivered only by the daemon: a stopped daemon delays its loops. `state.loops` is written only from that daemon, through the same command-file path as `job start`.

## Souls

A **soul** is a named identity the agent can put on. It is a row in `souls`
(`name` unique, `content`, author, timestamps) and lives in the state database —
there is no file mirror, because two truths would make `list` / `delete` / rename a
reconciliation problem. The library is global across bots; **the binding is per
conversation**.

```bash
agent-relay soul set --name reviewer --content @/tmp/reviewer.md
agent-relay soul list            # marks the soul the current conversation is using
agent-relay soul show reviewer   # JSON: name + the whole body
agent-relay soul load reviewer   # bind it here and print the body for this turn
agent-relay soul unload
agent-relay soul delete reviewer # refused soul-in-use while a conversation holds it
```

A conversation is `(thread, bot)`, so two bots in one thread can wear different
souls and the same bot can wear different souls in two threads. `load` / `unload`
need a turn's conversation id; the rest also work from a terminal.

**A soul is a role, not a rulebook.** The kernel opens the prompt with a fixed
`<soul>` shell ("这是你的灵魂：你是谁、从哪来、怎么看人看事、怎么说话") and the
developer identity block keeps the boundary: a soul decides who you are and how you
speak, never tools, safety or delivery. The body is capped at 4 KiB and may not
contain a `<soul` / `</soul>` tag, refused at `set` rather than truncated at
injection.

**Switching is a new session, because context cannot be retracted.** Binding a soul
(or unbinding one) marks the conversation for a reset: at the start of the next
turn the relay closes the live worker, clears `conversations.agent_session_id` and
sends the full first prompt, so the new soul (or no soul) is the only identity in
context. The turn in flight is never killed; it finishes in the old voice, and the
`load` result already carries the body if it wants to use it immediately. The cost
is the session's memory — the thread itself is still readable with
`thread read`. Loading the soul already active is a no-op; a fresh session with no
other change is `conversation reload` below. Editing a soul in use marks every
conversation holding it for the same reset.

Only a human-triggered turn may `set` or `delete` (the daemon reads
`jobs.author_type`); from a terminal the CLI also requires stdin to be a TTY.
A bot-triggered turn is refused `human-only`, so third-party text in a thread cannot
plant a persistent identity. `load` / `unload` are refused `not-in-turn` outside a
conversation, and `unload` with nothing active is refused `no-soul` — neither
changes the next turn.

A `schedule` / wake round resumes the session it was queued against, so it does not
carry a switch: the reset lands on the next ordinary turn in that conversation.

## Reload a conversation

```bash
agent-relay conversation reload   # drop this conversation's context
agent-relay conversation status   # JSON: id, session id, pending flag, soul
```

**A reload is a context switch, not a restart.** The daemon is not restarted — code
and config changes still need `agent-relay restart`, which is a different switch that
happens to look like the same one from the next turn. Nothing is deleted either: the
conversation row, its thread root and the soul binding all stay, and only the harness
session handle is dropped. A reload sets the same `reset_pending` flag a soul switch
sets, so there is one column, one clear path, and no question about what happens when
both are asked at once.

It acts on **the conversation asking**, and only on it: the CLI reads the id out of
`AGENT_RELAY_CONVERSATION_ID`, and the daemon re-checks that the caller's own turn is
the one being switched. Another conversation is untouched. Only a human's own turn may
ask — outside a turn is refused `not-in-turn`, a bot's turn `human-only`, for the same
reason `soul set` is: text in a thread should not be able to plant a conversation's
context.

The turn asking for it is left alone. The flag lands at the start of the **next**
ordinary message: the relay closes the live worker, clears `conversations.agent_session_id`
and sends the full first prompt. The reply names the session it dropped, so a null
means this conversation was already cold. A `schedule` / wake round does not spend it —
the flag waits for the next ordinary message, exactly like a soul switch. The soul
survives: a reload clears the context, not the identity. Use `conversation status` to
read what the conversation is holding before you drop it.

A conversation also reloads **by itself** when nothing has happened in it for 30
minutes (`CONVERSATION_RELOAD_IDLE_MS` in `src/shared/limits.mjs`): the next ordinary
message drops the stale session instead of resuming it, exactly like `reload` with the
flag already set, and no notice is posted. The idle clock is the **end of the previous
turn**, read from the conversation's own job rows — not the thread's last message, and
never the turn that just arrived. A scheduled or wake round is still not where a reload
lands; the rule waits for the next ordinary message like everything else.

That first turn carries a `relay_note kind="reload"` block: the context is gone, the
harness session it replaced is named, and the new session is told to rebuild from the
thread with `agent-relay thread read --all` before answering. The flag is why
`thread read` has `--all`: the bot's cursor is a property of the thread, not of the
session, so a cold session's ordinary read returns almost nothing. `--all` reads the
whole cached thread once and still advances the cursor.

## Structure

```
src/
├── cli.mjs                 entry: what each action does, one body per command
├── command.mjs             the command tree: declared flags, two help pages, exit codes
├── help.mjs                one-page renderer shared by the command families
├── config.mjs              paths, env files, state/command locations
├── shared/                 chunking, json, time, logging, retention, prompts, env, fs, boot
├── state/                  state schema + atomic store
├── jobs/                   job model, leases, delivery plan, worker signals, next action, help
├── loops/                  loop model, cron schedule, rounds, history, help
├── runtime/                core loop, prompts, stall notice, instance lock
├── notices/                notice service (emit / match / prune)
├── souls/                  identity library: name/content shape + help
├── conversations/          this conversation's context: reload + help
├── prompts/                one file per prompt + messages/
└── platforms/              slack adapter + shared helpers
```

Design rules:

- **Platform code never holds cross-call state.** Conversations live in the job
  and arrive via `ctx`; the adapter only translates protocol.
- **The adapter is the only place that knows Slack.** `src/platforms/slack.mjs`
  owns every protocol detail and the runtime reaches it through `ctx`, never
  through a platform name; shared behaviour (root-text cache, conversation
  pruning) lives in `src/platforms/shared/`. There is one platform, so there is
  no registry, no name to select and no per-platform branch.
- **One prompt, one file.** `src/prompts/common.md` is the shared first-turn block
  (`<system>` + `<iron_rules>`): the conversation's own words come first, then it.
  `message.md` is the turn's message block, `notice.md` the notice entry,
  `scheduled.md` a scheduled turn's relay head plus its brief, `loop.md` a loop round
  in three blocks: the round's context (loop, round, previous round, bot), its
  delivery boundary (the quiet word), and the loop's task (`<round_task>`);
  `messages/steer.md` is the note that follows a mid-turn message's block.
  A file spliced into more than one prompt lives in its own file; anything used once
  lives in the prompt that sends it. `src/runtime/prompts.mjs` only assembles.
- **The ledger is not relay's.** Relay decides which job runs when and how it
  stops; the pi extension and the agent-hours service own every ledger row.
- **Row id is the address; the display key is a label.** Jobs hang on
  `conversations.id` or `loop_rounds.id`. Busy checks and worker maps use that row
  address (`c:N` / `r:N`). The string `slack-<ts>-<bot>` / `<loopId>-r<N>` is for
  logs, CLI, and OpenCode titles — not the kernel map key.
- **A conversation key is the name a message will share with its own thread.** A root
  message has no thread yet, so its key is `th-<its own message id>`; the replies that
  later form its thread carry that id as `root_id`, which lands them on the same key.
  Never fall back to a per-message key for a root message: it splits one conversation
  into two sessions and makes steering impossible.
- **A bound delivery resolves the conversation's message, not the key.** The key names
  a conversation; the platform needs a message id to thread under, and only a key that
  came from a message is one. A job carrying `boundKey` resolves it at delivery time:
  the conversation's recorded message id, a notice's own message for `notice-<id>`,
  then `resolveThread` for keys that are already message ids — and the channel top when
  none answers. A round records the message it delivered, so a later turn has a target.
- **Progress is one signal, not a per-tool one.** The runtime asks a single
  question — may this round keep running — from two facts it already has: the
  time of the last progress, and whether any tool call is open. It never learns
  a tool's name or parses its arguments; a harness that wants longer patience
  says so by keeping the round alive, not by declaring a budget.
- **A notice the relay raises is posted at the channel top, never inside a thread.**
  Its own message id is the thread root and the reply target, and the bot that posted it
  owns the thread: a reply opens the ordinary conversation on that root with the
  notice body as context. The top is where a person finds it; inside a thread it is
  one more line in a conversation nobody is looking at. `notice emit --thread <ts>` is
  the deliberate exception: a notice sent into an existing thread joins it and does not
  take it over. A notice never steers another conversation — the reply belongs to the
  thread the notice opened, and there it steers that thread's own running turn.
- **A wake round reads up to the message that woke it.** `thread read` takes
  `--through <ts>`, and the prompt passes the inbound message id. A message the
  person sends after the trigger belongs to its own job, not to this turn's
  instruction; the cursor stops at `through`, so the next round still sees it.
  Without `--through` the read is the same incremental window as before.
- **A stall notice is a question, not a fuse.** Silence earns a notice at the
  channel top, and the relay does nothing else until a person answers it: the
  round is never terminated because the notice went unanswered. Replying is the
  only way to end it, and the reply reaches `restart`, which bills the stuck
  round to its last progress and reopens the same session.
- **Every request a harness sends the kernel gets an answer.** A harness that asks
  the client something mid-turn — ACP `session/request_permission`, grok's
  `_x.ai/ask_user_question`, a pi extension's `select` — waits until that request
  is answered; an unanswered one is a round that never ends, which is how one
  question once cost ten minutes of silence and a stall notice. Permission stays
  `allow-always` (these harnesses run unattended), an ask is closed with a terminal
  outcome, and anything unrecognised is refused by name (`-32601`). The kernel then
  says so in its own words: a worker that takes a native steer gets
  `messages/ask-unavailable.md` in the same turn; a worker without one (ACP grok) has
  its turn cancelled and the same note sent as the round's next prompt, because the
  `chat_about_this` outcome alone reads as "someone is here to discuss". The third
  ask in one round is not a question any more — the round is stopped and billed `E3002`. A frame carrying `method` is
  a request, never a response: server requests reuse small ids (`0`, `1`) that
  collide with ours, so matching them by id resolves the wrong promise.
- **What the kernel says is not what the person says.** Every message the relay
  injects on its own initiative — a restart note, an empty-answer retry, an
  unavailable ask — is one `<relay_note kind="…">` block. Text the person added
  through `job restart` sits outside it, so the model can tell an instruction from
  a kernel note. These notes never appear in the first-turn prompt, so the prompt
  budget does not move for them.
- **A user round has a wall-clock budget; a loop round has a backstop instead.**
  A conversation round is capped at 90 minutes and cut at the moment the budget
  expires; its receipt records that stop time.
  A loop round is never cut for being slow: it earns a notice at 45 minutes, is
  reminded every two hours up to three times, and at six hours is parked —
  stopped with its session kept, so `job restart` resumes it rather than
  restarting from nothing. Parking exists so that a stuck round cannot hold a
  worker and starve the reply that would have freed it. A conversation keeps no
  running total: a key that has spent hours today starts its next round like any
  other, because the budget that stops a round is the round's own.
- **The relay delivers what the turn says; it does not edit the message.** A
  body that is the single quiet word `NOOP` (decoration and case ignored) means
  "nothing to report" and posts nothing, whatever the entry — loop round,
  scheduled turn, or reply to a person, including one answer segment of a
  streamed reply. Every other body goes out exactly as the model wrote it, and no
  prefix or split point is stripped. When the relay has to speak for itself — an
  empty answer, a lost delivery, a terminated round — it posts a code from
  `src/runtime/replies.mjs`, never a marker spliced into the model's text.
  Keeping working notes out of the message is the prompt's job — a rule the kernel
  would have to guess at is a rule it gets wrong.
- **State is written once per window, not once per mutation.** `save()` marks the
  document dirty; the store writes one atomic snapshot per flush window
  (`STATE_FLUSH_MS`, 200 ms). Anything another process can see flushes first: a
  command result, a platform delivery, a process exit, the end of a turn. A reader
  of the state file therefore sees either the previous snapshot or the next
  complete one, never a partial write — and a `SIGKILL` can only lose the last
  window's mutations, never the file. The snapshot is compact JSON: this file is
  machine-read, and the indentation was 2 MB of encoding per write.
- **A lease is identity, not a liveness pulse.** A worker's lease is `pid` plus
  the process start ticks read once at spawn; nothing refreshes it on a timer,
  and no elapsed time makes it expire. A job is alive only while that exact
  process exists, which is what makes reap-after-crash work at any delay.
  Platform-connection heartbeats (Slack `ping`/`pong`) are a different
  mechanism and stay where they are.
- **The CLI asks the daemon; it never reads the state document.** Every answer a
  command prints comes back inside `sendCommand`'s `result`; the daemon resolves
  ids, keys and thread channels against what it holds, and a command that did
  nothing (`nothing-to-cancel`, `not-running`, `nothing-to-redeliver`) is a
  `refused`, never a success word. A read of `stateFile()` on the CLI side is
  either a second truth or a stale one: the daemon writes SQLite now, so that
  snapshot stopped moving — and a CLI that reports from it reports from a freeze.

## The adapter

One platform: Slack over Socket Mode, and a reply lands in the thread its `ts` names.
There is no platform registry and nothing selects a platform — `src/platforms/slack.mjs`
is imported directly.

Adapter contract (`src/platforms/slack.mjs`): every method the runtime calls is
required. `postNotice` must be callable before `start()` so the CLI can emit notices
without a running daemon.

`reply` resolves to `{ messageId }` or **throws** — a null result is read as "nothing was
sent", so a platform that swallows its own error loses the answer. The thrown error
carries `retryable: false` when a second attempt cannot succeed (`invalid_thread_ts`,
`channel_not_found`, a missing token); everything else is retried three times with
`DELIVERY_BACKOFF_MS` (1.5s / 5s / 15s). A retry of a chunk that may already have landed
asks `locateReply(ctx, { text, since })` first and adopts the message it finds instead of
posting a duplicate. When every attempt fails the job ends `failed` / `reply-failed`,
the answer stays in the state, and an `E4001` goes into the conversation thread first —
only a thread that is itself unreachable (`invalid_thread_ts`, `channel_not_found`, …)
falls back to the system group. `job.code` and the log's `scope` / `landed` say what was
lost and where the code went; `job redeliver` resends the stored answer, skipping the
parts already sent by their hash.

Attachments: slack downloads `url_private_download` with the bot token — that token
needs the `files:read` scope, and a 200 `text/html` body means the scope is missing.
All write into
`uploads/<chat>/<yyyymmdd>/`, capped at 4 files per inbound message (20 MB each,
7-day retention) by `src/platforms/shared/uploads.mjs`. Images reach the worker as
image blocks; every other file is listed by path inside the turn's
`<message_attachments>` block, so the template — not the kernel — says what those
paths are.

Outbound images are the mirror of that: a worker asks for a picture to be sent by
putting `![](/absolute/path.png)` on a line of its own in stdout (png/jpg/jpeg/gif/webp,
20 MB each, at most 8 per reply). `extractMedia()` removes those lines, the delivery plan
sends every text chunk first and the images after, and only the adapters that implement
`postMedia` upload anything — slack walks `files.getUploadURLExternal` → upload →
`files.completeUploadExternal` into the same thread, so that token also needs the
`files:write` scope; without it the image degrades into a text note plus one alert.

## Run

```bash
bun scripts/install.mjs            # link agent-relay into ~/.local/bin
bun scripts/install.mjs --systemd  # also link the systemd template unit
agent-relay serve
```

Configuration lives in `~/.config/agent-relay/` (override the directory with
`AGENT_RELAY_CONFIG_DIR`):

```
config.json                         # credentials, groups and deployment identity (0600)
relay-<platform>.json               # state: conversations, jobs, notices
relay-<platform>.cmd/               # CLI → daemon command queue
prompts/                            # per-job and per-loop prompt overrides
logs/<platform>/<day>.jsonl
```

`config.json` has one section per platform plus an optional `relay` section. This is the
whole file; no other key is read.

| top level | required | what it is |
| --- | --- | --- |
| `slack` | for the slack daemon | the Slack section below |
| `relay` | no | deployment identity (display zone, systemd unit), table below |

`slack`:

| key | required | what it is |
| --- | --- | --- |
| `bots.<id>` | at startup | one entry per Slack app; wired harnesses today: `pi`, `grok`, `omp`, `opencode` |
| `bots.<id>.appToken` | at startup | `xapp-…`, that app's Socket Mode connection |
| `bots.<id>.botToken` | at startup | `xoxb-…`, posting / editing / reactions as that bot |
| `bots.<id>.botUser` | at startup | that bot's user id (thread reads keep its own messages and mark them `self`) |
| `bots.<id>.worker.bin` | no | harness binary for that bot (`pi` / `grok` / `omp` / `opencode`); defaults to `pi` |
| `bots.<id>.emoji` | no, `thinking_face` | reaction on that bot's turns: a custom emoji name (`pi`) or a standard one; an unknown name falls back to `thinking_face` |

New Slack apps start from [`docs/slack-bot/manifest.template.json`](docs/slack-bot/manifest.template.json) (includes `channels:join` so the bot can enter public channels itself). Steps: [`docs/slack-bot/create-bot.md`](docs/slack-bot/create-bot.md).
| `allowedUser` | at startup | the one Slack user id whose messages are accepted |
| `defaultGroup` | no, `system` | the group a notice falls back to |
| `groups.<name>` | at startup | group name → channel id; a notice's destination |
| `listen.deny` | no, `[]` | channel ids the adapter ignores completely — including replies to a notice posted there |

A flat `appToken` / `botToken` / `botUser` on `slack` still starts: the daemon migrates them to `bots.pi` with one warning. Prefer the `bots` table. One process opens one Socket Mode connection per bot. A channel with a single present bot accepts without `@`; two or more require an `@` mention (or a bare reply while that bot is the thread's exclusive speaker). `@` another bot in the same thread makes only the newly mentioned bot(s) wake — the prior speaker stays silent. `@` via the App entry (`B…`) or the member entry (`U…`) both count; write the native `<@U…>` tag (or `<@U…|label>`) in the body. A mention alone inside a code span loses its backticks; a span with other text is left alone. The old `@name:id` label is no longer rewritten. Fenced code is left alone. `loop create` needs `--bot <id>`.

A message that arrives while a turn is running: a harness with a native steer (pi, omp) takes it mid-turn; opencode takes it the same way (`delivery: "steer"` over HTTP); any other ACP harness refuses a second prompt, so the relay stops the running turn and starts the message as its own round. A stopped turn's unfinished text is never posted. What a steered turn receives is the same block a turn's own message gets — `<sender>`, `<ts>`, `<content>` — followed by `messages/steer.md`, one `<relay_note kind="steer">` saying it joined a round already running. The words are a row in `job_steers` the moment they land and are marked consumed when the turn takes them, so a restart still knows what was said; a wake (`--join`) is the relay's own brief and keeps no `<sender>`.

An `opencode` bot runs one private `opencode serve` per bot and one HTTP session per conversation. Every assistant turn in a session the relay owns is delivered to its thread exactly once, whether the relay prompted it or the server started it (a subagent waking its parent); child sessions and sessions the relay never created are ignored. Delivery is deduped by `assistantMessageID`, so an SSE reconnect cannot post the same answer twice. The server stops after the worker idle limit (3h) with nothing running, and the next message restarts it and resumes the session by id; a crash does the same. Because the server process is shared, per-turn row identity (`AGENT_RELAY_CONVERSATION_ID` / `AGENT_RELAY_LOOP_ROUND_ID`) is stripped from the shared server env; OpenCode session `title` may still carry the display key (`slack-…`) as a label only.

Conversation turns: the first turn of a `(thread, bot)` session gets the composed prompt once; later turns send only the user message block. The prompt tells the agent its own identity (`<bot>:<user id>`); the shared common block carries the stable thread read command with `--channel … --thread …` (no `--bot`: it defaults to `AGENT_RELAY_BOT`), and every turn's message block carries `<message_ts>` for that round's trigger. The command uses that value as `--through`, so a long-lived session reads up to the current round instead of staying pinned to its first message — the relay does not fetch history or inject a transcript. Single-session workers still receive `AGENT_RELAY_CHANNEL` / `AGENT_RELAY_THREAD` / `AGENT_RELAY_BOT` for compatibility; pooled opencode sessions must take `--channel` / `--thread` from the prompt because those env vars are not per slot. `schedule` takes its target from `AGENT_RELAY_CONVERSATION_ID` or `AGENT_RELAY_LOOP_ROUND_ID` (no `--key`). The CLI answers in JSON with the messages after that bot's own cursor — its own messages included and marked `self: true|false` — plus `latest`, the message it is answering. Authors and mentions are labelled `name:id` (`Hao:U…`, `pi:U…`) from the bot table and a `<configDir>/users.json` cache, so an agent can tell its own id from another bot's without guessing. Chat history is cached under `<configDir>/threads/`, so a failed fetch still answers from cache (`stale: true`) and an unreadable thread answers `{ok: false, error, hint}` instead of throwing. Grok ACP sessions resume with `session/load` using `convs[key].harnessSessionId` so they do not re-open a blank session every job.

Slack reaction emoji for a turn: one reaction per bot, added when the message is accepted (including while it waits in the queue) and removed on settle / fail / interrupt. `slack.bots.<id>.emoji` picks the name (default `thinking_face`); a name the workspace does not have falls back to `thinking_face` with one `emoji-fallback` warning, and a bot without `reactions:write` gets no reaction and one `reactions-missing-scope` warning.

Grok replies are cut at the same boundary as Pi's: text streamed before a tool call closes as `stopReason: toolUse`. Short narration ("先查…再…") stays inside the session; narration at least `NARRATION_MIN_CHARS` long is collected and merged ahead of the closing message, so a turn still posts exactly one message — and a turn that ends without a closing message delivers its collected narration as the round's answer.

Listening is not the group table. The adapter accepts a message from any channel the
bot is in, as long as the author is `allowedUser` and the channel is not in
`listen.deny` — inviting the bot is what makes a channel usable, and a typo in `deny`
(a value that is not a channel id) stops the daemon at startup instead of muting the
wrong thing. A deny entry is all-or-nothing: nothing from that channel is read, not
even a reply to a notice posted there.

A group name matches `[a-z][a-z0-9-]{0,15}`. The table holds notice destinations only:
`system`, `loop` and `hours`, each carrying one kind of notice. A sender names its group
with `--channel system`, and a channel outside the table is named by id
(`--channel C…`). A group that a notice raised by the relay names but the table lacks
falls back to `defaultGroup` (`system` unless configured) with one warning — a notice is
never lost to a typo. `notice emit --channel` refuses a name that is neither a configured
group nor a channel id, so a typo cannot silently land in the default group. A
conversation needs no group: a reply goes back to the thread the message came from, so
no entry in the table is "the channel I talk in".

`relay` carries deployment identity, not tuning:

| key | default | what it is |
| --- | --- | --- |
| `timeZone` | `""` | the zone cron, log days and upload folders are read in. `""` is this machine's zone; otherwise an IANA name such as `Asia/Shanghai` |
| `restart.unit` | `agent-relay@%p` | the systemd unit a restart drives, `%p` being the platform |

How the relay behaves is not a config key. Worker idle and synthetic settle, the
conversation budget, parallel workers, the stall thresholds and watchdog cadence,
budget grace, the bot→bot handoff budget, the loop notice/reminder/park limits, the
restart wait/settle/health/spawn timeouts, and the ACP pool are named constants in
`src/shared/limits.mjs`. Changing one is a code change with a test, not a config edit.
Messages always queue, and scheduling a due turn never pushes a user message out; a
200-message backlog trips a circuit breaker that posts one `N4001`. Grok shares ACP
processes (`src/workers/acp-pool.mjs`); opencode is HTTP-only, pi/omp stay 1:1.

Session-level delivery stays attributed to the original thread until the session is idle-closed, so host auto-wake answers (background monitors, no `session/prompt` from the relay) can still reach Slack. Grok ends those turns with `_x.ai/session_notification` `{ sessionUpdate: "turn_completed", stop_reason }` (not `session/prompt_complete`); the worker settles on that frame when no client prompt is in flight and flushes the buffered closing `agent_message_chunk` text. The built-in synthetic settle (10m) remains the silence fallback when no terminal arrives. Orphan-path journal lines `acp-wire` record vendor/terminal frames only (not every chunk).

A retired key (`worker.idleMs`, `stall.silenceMs`, `pool.enabled`, …) is refused at
startup with its name and why it went away, plus the exact command that drops it:
`bun scripts/migrate-config.mjs --dry-run` reports what would change, and
`bun scripts/migrate-config.mjs` strips every retired key from `config.json` and
leaves the rest of the file alone. A wrong type, an unknown key or a zone name `Intl`
does not know is refused the same way.

Only process identity stays in the environment: `HOME`, `AGENT_RELAY_CONFIG_DIR`
(the config file cannot say where it lives), `AGENT_RELAY_WORKDIR`,
`AGENT_RELAY_SESSIONS_DIR`, `AGENT_RELAY_PLATFORM`, and the per-turn
`AGENT_RELAY_SELF_CHAIN` plus exactly one of `AGENT_RELAY_CONVERSATION_ID` /
`AGENT_RELAY_LOOP_ROUND_ID`, plus `AGENT_RELAY_BOT` / `AGENT_RELAY_CHANNEL` /
`AGENT_RELAY_THREAD` so a worker can read its own thread. Every other `AGENT_RELAY_*` knob is
ignored now — tuning is the config file's job.

CLI commands write a JSON file into `relay-<platform>.cmd/` and wait up to 20s for
the daemon to consume it: `delivered` means the daemon handled it, `pending` means
the daemon is not running.

`serve` takes `serve-<platform>.pid` in the config directory and refuses to start
when another live process holds it, so two instances can never overwrite each
other's state. A stale pid file is reclaimed automatically.

## Upgrade

Restart a running instance without killing the jobs that are still working:

```bash
git -C ~/code/agent-relay pull --ff-only
bun scripts/install.mjs
agent-relay restart
```

`agent-relay restart` takes no platform: it sends one request to the daemon,
which restarts itself once it has nothing `queued` or `running`
and nothing whose `updatedAt` is inside the 15s settle window. The
settle window exists because `applyWorkerResult()` saves the new status *before*
awaiting the delivery: a job that finished mid-check is still a reply on its way
out.

The wait defaults to no deadline (`--wait 0`); `--wait 30m` sets a positive deadline. A request with a deadline that never
finds an idle daemon expires and restarts nothing; with no deadline it stays
pending until the daemon is idle, a newer request replaces it, or someone cancels.
A second request replaces the first — one slot, `seq` grows, and a
request that arrives while a restart is already in flight becomes the next one.

The daemon that takes the request does not perform the restart itself: it spawns a
one-shot `relay-restart-slack` unit that runs `agent-relay restart --execute`,
which restarts `agent-relay@slack` and requires both `is-active` and a changed
`MainPID` within 60s. On success the new instance posts
`N1002` to the system group (request / waited / finished); `N1001` still only fires
when the boot id changes (whole-machine reboot). A failed or expired restart posts
`E6001` to the system group.

Spawning that unit is confirmed, not assumed. `systemd-run` runs with `--no-block`
and its own exit is awaited, bounded by 15s: exit 0 means
systemd owns the job, anything else is reported as `could not start the restart
unit` rather than printed as a restart that did not happen. The distinction is not
academic — the caller can be a transient unit that exits immediately, and its cgroup
takes an unanswered bus request with it. The daemon waits for the same exit and
falls back to `systemctl --user restart` when the one-shot unit could not be
registered.
Everything the restart says is in the system group: `N1002` when a requested restart
finishes, `N1001` on a new boot id, `E6001` for an expiry or a failed restart. Two
message templates are left in `src/prompts/messages/`: the resume prompt the kernel
prepends to a restarted round, and the one it sends when a terminal arrived with zero
content frames and the round is asked to say the same thing again.

`agent-relay-upgrade` and `scripts/relay-upgrade.sh` are gone as of this verb: one
entry point, no shim.

## Privacy and retention

Everything identifying lives in `~/.config/agent-relay/`, never in the sources:

- no platform ids, tenant names, channels or hosts are baked in — `AGENT_RELAY_ALLOWED_USER`
  (slack) and `AGENT_RELAY_SLACK_CHANNEL` are required, a missing value fails
  the start instead of falling back to a default;
- credentials live in `*.env` files, config dirs are `0700`, state/log/command files
  are `0600`; a leftover `slack.cookies` in the config is ignored with one warning —
  replies are located with the bot token, so nothing here expires;
- prompt text can be overridden per deployment: a same-named file under
  `~/.config/agent-relay/prompts/` wins over the built-in template;

Retention runs at startup and every 24h (`core.pruneLogs()`):

| data | window |
| --- | --- |
| event logs | 72h |
| command queue files | 10min (also deleted the first time they are seen stale) |
| uploaded attachments | 7 days |
| notices | 7 days, max 500 |
| finished jobs | 30 days, max 2000 (scheduled, queued and active jobs are never pruned; a scheduled turn past its grace is cancelled) |
| conversations | 30 days |
| dedupe ids | 72h, max 5000 |

## Migrating from a `taskradar` layout

```bash
bun scripts/migrate-config.mjs --dry-run
bun scripts/migrate-config.mjs
```

It copies env files, upgrades `relay-<platform>.json` to the current state
schema (adding the `notices` table), and strips every retired key from an
existing `config.json`, reporting what it dropped — the one command that turns a
pre-limits config into a startable one. The legacy files are left untouched.

## Tests

```bash
bun test        # unit and integration, milliseconds
bun run e2e     # process level, seconds
```

Tests live next to the code they cover under `test/`, one file per module;
`test/e2e/` holds the process-level scripts, which spawn real workers and write
real state and event files, faking only the IM delivery.

## Contributing

`main` only takes squash-merged pull requests: branch, push, open a PR, merge.
[`AGENTS.md`](AGENTS.md) records the conventions this repository expects from a
change — the test evidence a PR carries and how a change reaches the running
daemon.
