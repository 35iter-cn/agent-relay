# Writing a loop

A loop is a prompt that runs on a clock: every round opens a fresh conversation, reads the rules in the loop directory, does the work, reports, and ends. This document covers the directory layout, the main entry, and how a running loop evolves. For the commands themselves, see `agent-relay loop --help`.

Before writing or changing any loop, check whether `<configDir>/prompts/loops/README.md` exists (the `prompt:` section of `agent-relay loop --help` prints its path and whether it is there). If it does, follow it — it is this machine's local conventions and may override this document's writing rules, but never the kernel's hard rules: where the prompt lives, the shape of delivery, the meaning of `NOOP`.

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
- No delivery: "the body is the message", "which channel it goes to", and the quiet mechanics are all carried by the kernel; writing them here only goes stale. State clearly what counts as nothing worth reporting — that is all the main entry owes on quiet.
- The shape of the answer may be written: what the reader must tell at a glance, what one conclusion looks like, what must never be omitted. That is content, not channel.

### The four sections

Take what is needed; when a section cannot be filled, write fewer sections — do not pad with empty words:

| Section              | What goes in it                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- |
| What this round does | One to three lines: the task and the stopping condition; do not restate the directory, do not tell background stories |
| Judgment criteria    | Definitions, thresholds, criteria, decision tables; write anything tabular as a table                                 |
| Method               | Commands, order, time limits, what to do on failure, what may and may not be written                                  |
| What is forbidden    | Over-boundary actions, known pitfalls; one sentence per item                                                          |

### Skills carry the generic parts

The loop prompt is read every round and holds only what this round does. Generic capabilities belong in skills: written for this loop, or reused from an existing one. The main entry keeps only the reference: the skill name and which part of its flow to run, e.g. `REQUIRED SUB-SKILL: use <name>` plus one sentence making the flow clear. Do not explain why it is used; do not restate the skill's steps.

## Lifecycle and iteration

Write the directory (at least `prompt.md`), then `agent-relay loop create --slug <slug> --bot <bot> --cron "<expr>"`; `loop run <id>` runs one round first and `round list --loop <id>` shows what it said, then trust the clock. Every later round re-reads the files at open, so edits take effect the next round; three consecutive unreadable files pause the loop. `agent-relay loop --help` lists the commands.

The rules are not final after writing — missing cases and awkward steps surface after a few rounds, and the round they surface in is the round to fix them:

- What to change: cases not considered, steps that do not work or take a detour, newly stepped-on pitfalls, details of the criteria; add `references/` and `scripts/` when needed.
- How to change it: by default, edit the files under the loop directory right in that round, and say in that round's report what changed and why; follow the local rules when they ask for something else (e.g. a PR).
- Never changed inside iteration: the task goal, the authorized scope. To change either, ask a person first.
