import { renderHelp } from "../help.ts";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const LOOP_DOC = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "docs",
  "loop-prompts.md",
);
function configDirOf() {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  return process.env.AGENT_RELAY_CONFIG_DIR ?? join(home, ".config/agent-relay");
}

const PROMPT_DIR = "<configDir>/prompts/loops/<id>/prompt.md";

export const LOOP_VERBS = [
  {
    verb: "create",
    usage: 'loop create --slug <name> --bot <id> --cron "<expr>" [--title <text>]',
    detail: [
      '--slug <name>    required; the id becomes <name>-slack, so "intake" → intake-slack',
      "--bot <id>       required; the bot that runs and posts this loop, one of this relay's bots",
      "--title <text>   the name in each message header, ≤80 bytes, defaults to the loop id",
      `the prompt is ${PROMPT_DIR}: write it first, create refuses when it is missing or empty`,
    ],
    example: 'agent-relay loop create --slug intake --bot pi --cron "0 9 * * 1-5"',
  },
  {
    verb: "update",
    usage: 'loop update <id> [--cron "<expr>" | --title <text> | --bot <id>]',
    detail: [
      "one field per call; the flags you leave out stay as they are; the prompt is edited in its file",
      "a new --cron clears the last skipped point; a paused loop stays paused until loop resume",
      '--title "" clears the header name and falls back to the loop id',
      "a new --bot lands on the next round; the counter, the history and an in-flight round stay",
      "a new --bot clears failStreak, like loop resume; writing the bot it already has changes nothing",
    ],
    example: 'agent-relay loop update media-archive-slack --cron "0 13 * * *"',
  },
  {
    verb: "list",
    usage: "loop list",
    detail: ["every loop, armed and paused"],
    example: "agent-relay loop list",
  },
  {
    verb: "show",
    usage: "loop show <id>",
    detail: ["definition, state, next due point and the last round"],
    example: "agent-relay loop show intake-slack",
  },
  {
    verb: "run",
    usage: "loop run <id>",
    detail: [
      "one round right now, trigger=manual, whatever the schedule says; lastRunAt moves to now",
    ],
    example: "agent-relay loop run intake-slack",
  },
  {
    verb: "log",
    usage: "loop log <id> [--limit 20]",
    detail: [
      "a header row then one line per round, newest first:",
      "runId, time, trigger, outcome, agent session id, error",
    ],
    example: "agent-relay loop log intake-slack --limit 5",
  },
  {
    verb: "show-run",
    usage: "loop show-run <runId>",
    detail: [
      "one round's full output, up to 32 KiB; the header line carries run id, trigger, outcome,",
      "message id, bot, loop-round row id, the agent session id, and the transcript path",
      "a runtime that reports no file gets a read: line pointing at where it keeps transcripts",
    ],
    example: "agent-relay loop show-run intake-slack-r42",
  },
  {
    verb: "pause",
    usage: "loop pause <id>",
    detail: ["stops the clock; a round already running finishes"],
    example: "agent-relay loop pause intake-slack",
  },
  {
    verb: "resume",
    usage: "loop resume <id>",
    detail: ["back on the schedule, next due computed from now, failStreak reset to zero"],
    example: "agent-relay loop resume intake-slack",
  },
  {
    verb: "delete",
    usage: "loop delete <id>",
    detail: [
      "removes the loop, its rounds and its round history; the id is free again",
      "refused:busy while a round or a schedule aimed at one of its rounds is still open",
      "the prompt directory stays; remove it yourself",
    ],
    example: "agent-relay loop delete intake-slack",
  },
  {
    verb: "doctor",
    usage: "loop doctor",
    detail: [
      "read-only audit: id shape, canonical prompt path, a non-empty file, a schedule that still resolves",
      "prints <id>\\t<ok|warn|fail>\\t<problems>; exit 3 when anything fails",
    ],
    example: "agent-relay loop doctor",
  },
];

const LOOP_SECTIONS = [
  {
    heading: "flow",
    lines: [
      "mkdir -p <configDir>/prompts/loops/intake-slack",
      "$EDITOR <configDir>/prompts/loops/intake-slack/prompt.md    # read prompt: first",
      'agent-relay loop create --slug intake --bot pi --cron "0 9 * * 1-5"',
      "agent-relay loop run intake-slack        # prove one round before trusting the schedule",
      "agent-relay loop log intake-slack        # then read what it actually said",
      "agent-relay loop show-run <id>-r<N>      # follow its transcript pointer into the raw session",
    ],
  },
  {
    heading: "schedule",
    lines: [
      "<expr> is 5 fields: min hour dom mon dow, in the machine's zone; 0 and 7 are Sunday",
      'dom and dow both set → OR: "0 9 1 * 1" is the 1st of the month, or every Monday 09:00',
      'L alone in the dom field is the last day of the month: "0 21 L * *"',
      "next due = the first match after the last trigger",
      "a round still running when the next is due skips that point; skipped points are not caught up",
      'steps follow the calendar, so "*/45" alternates 45 and 15; use 60 or 120 for even spacing',
      "a one-shot reminder is `agent-relay schedule --in 30m`, not a loop",
    ],
  },
  {
    heading: "prompt",
    lines: () => {
      const rules = join(configDirOf(), "prompts", "loops", "README.md");
      return [
        `how to write a loop: ${LOOP_DOC}`,
        `local rules: ${rules} (${existsSync(rules) ? "present, read it too" : "absent"})`,
      ];
    },
  },
  {
    heading: "limits",
    lines: [
      "20 loops per platform, 20 rounds per platform per hour, one round per loop at a time",
      "a skipped point is free; the hourly cap counts the rounds that ran",
      "3 failed rounds in a row → paused, with one notice",
      "a loop runs on one bot; `loop update <id> --bot <id>` moves it there from the next round",
    ],
  },
  {
    heading: "exit",
    lines: ["0 accepted (or printed locally) | 1 daemon not running | 3 refused:<reason>"],
  },
];

const LOOP_SUMMARY = [
  "one prompt directory, one schedule, a fresh session every round",
  "start at flow:, read prompt: before you write the prompt file",
];

export function loopHelp() {
  const sections = LOOP_SECTIONS.map((section) =>
    typeof section.lines === "function" ? { ...section, lines: section.lines() } : section,
  );
  return renderHelp({
    title: "agent-relay loop — a prompt on a clock, a fresh session every round",
    summary: LOOP_SUMMARY,
    verbs: LOOP_VERBS,
    sections,
  }).replaceAll("<configDir>", configDirOf());
}

/**
 * A bot id the slack table does not list is a typo, not a choice: the round
 * would run on the fallback worker and post under a bot that owns nothing. A
 * config without the section has no table to check against; the daemon refuses
 * to start on that anyway.
 */
