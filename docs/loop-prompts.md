# Writing a loop

A loop is a prompt that runs on a clock: every round opens a fresh conversation, reads the rules in the loop directory, does the work, reports, and ends. This document covers how the loop directory is organized, how to write the main entry, and how to change things once it is running. For the commands themselves, see `agent-relay loop --help`.

Contents: additional rules · directory layout · writing the main entry · delivery and quiet rounds · iterate per round · lifecycle

## Additional rules

Before writing or changing any loop, check whether `<configDir>/prompts/loops/README.md` exists (the `prompt:` section of `agent-relay loop --help` prints its absolute path and whether it is there). If it does, read it and follow it: it is the local conventions this machine's user wrote for agents, and it can override this document's writing conventions — including how changes land in the "Iterate per round" section.

It cannot override the kernel's hard rules: where the prompt lives, the shape of delivery, the meaning of `NOOP`. Those are enforced by code; writing them into local rules does nothing.

## Directory layout

One directory per loop, shaped like a skill:

```text
<configDir>/prompts/loops/<id>/
  prompt.md       the main entry: all the rules for this round
  references/     as needed: criteria tables, long examples, interface notes — read only when the main entry uses them
  scripts/        as needed: scripts this round runs
```

- `<id>` is `<slug>-slack`. `prompt.md` must exist and be non-empty; `loop create` and every round open check it.
- Every round's prompt carries `dir:` — the absolute path of this directory. The main entry references helper files with relative paths (`references/rows.md`), resolved against `dir:`.
- Logic that serves only this loop lives in the loop directory; write it as a skill only when it serves both the loop and people. A loop may point at a skill; a skill never points at a loop.
- When several loops run the same thing, point their directories at one copy of the content (e.g. symlinks); do not copy it twice.

## Writing the main entry

### Write only this round's task

- What to look at, how to judge, what to do, and what the answer must make visible.
- No scheduling: no cron, no "who runs it at 9 every day". The same file must stand on its own when run once by hand with `loop run` — the moment it is read is that round.
- No delivery: "the body is the message", "which channel it goes to", "how to be quiet" are all carried by the kernel; writing them here only goes stale.
- You may write the shape of the answer: what the reader must tell at a glance, what one conclusion looks like, what must never be omitted. That is content, not channel.

### The four sections

Take what you need; when you cannot fill one, write fewer sections — do not pad with empty words:

| Section | What goes in it |
| --- | --- |
| What this round does | One to three lines: the task and the stopping condition; do not restate the directory, do not tell background stories |
| Judgment criteria | Definitions, thresholds, criteria, decision tables; write anything tabular as a table |
| Method | Commands, order, time limits, what to do on failure, what may and may not be written |
| What is forbidden | Over-boundary actions, known pitfalls; one sentence per item |

### Calling a skill

Write only the skill name and which part of its flow to run: `REQUIRED SUB-SKILL: use \`<name>\``, followed by one sentence making the flow clear. Do not explain why it is used; do not restate the skill's steps.

### Format

- Over fifty lines: add a one-line contents header at the top (`Contents: …`, separated by `·`).
- Do not name a second rules file. Rules from elsewhere get merged in; if merging them would distort them, they do not belong here.
- One directory serves one thing.

## Delivery and quiet rounds

These are enforced by the kernel; the main entry only needs to cooperate:

- The first message of a round that then stops calling tools is that round's main report: it posts at once to the loop group under the round title. Later settle messages of the same round — and what background tasks started by this round say when they wake it — all go into the main report's thread. Process narration is not posted.
- A message that is exactly `NOOP` after trimming is not posted; if the whole round is like that, the round is quiet. `NOOP` anywhere else in a body is ordinary text.
- So the main entry must state clearly what counts as "nothing worth reporting" — this wording is enough; do not invent your own quiet rules. When a script or data happens to carry a marker also named `NOOP`, say the report should use a different phrasing ("nothing new" and the like) instead of copying it verbatim.

## Iterate per round

A loop's rules are not written once and finished. The first version usually misses cases and has awkward steps; they surface after a few rounds. The round they surface in is the round to change it:

- What to change: cases you did not consider, steps that do not work or take a detour, newly stepped-on pitfalls, details of the criteria; add `references/` and `scripts/` when needed.
- How to change it: by default, edit the files under the loop directory right in that round, and say in that round's report what you changed and why. When the additional rules ask for something else (e.g. going through a PR), follow them.
- Never changed inside iteration: the task goal, the authorized scope. To change either, ask a person first.

## Lifecycle

1. Write the directory: at least `prompt.md`.
2. `agent-relay loop create --slug <slug> --bot <bot> --cron "<expr>"`: looks up `prompt.md` by id; refuses when it is missing or empty.
3. `agent-relay loop run <id>` runs one round first; `agent-relay loop log <id>` shows what it actually said; then trust the clock.
4. Every later round re-reads the files at open; edits take effect the next round; when a file cannot be read, that round is recorded failed, and three consecutive failures pause the loop automatically.
5. `agent-relay loop delete <id>`: deletes the loop, its rounds, and the round history; the id is released and the same slug can be reused. Refuses (`busy`) while a round — or a schedule pointing at one of its rounds — is still unfinished. The loop directory is not deleted; remove it yourself if you want.