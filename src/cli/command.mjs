import { Command, CommanderError } from "commander";
import { jobHelp, scheduleHelp } from "../domain/jobs/help.mjs";
import { loopHelp } from "../domain/loops/help.mjs";
import { restartHelp } from "./restart/help.mjs";
import { serviceHelp } from "../adapters/service/help.mjs";
import { noticeHelp } from "../domain/notices/help.mjs";
import { threadHelp } from "../domain/threads/help.mjs";
import { soulHelp } from "../domain/souls/help.mjs";
import { conversationHelp } from "./conversations/help.mjs";
import { HELP_HINT, refuse } from "../infra/shared/refuse.mjs";

// Two pages and no third: the index below, and one page per command. An action is a
// positional argument of its command, never a subcommand — the tree has exactly two
// levels, so the library cannot grow a third one by accident.
export const COMMANDS = [
  { name: "serve", usage: "serve", summary: "run the daemon, started by the supervisor" },
  { name: "up", usage: "up", summary: "start the daemon, through the supervisor when there is one" },
  { name: "down", usage: "down", summary: "stop the daemon, flushing on the way out" },
  { name: "status", usage: "status", summary: "is the daemon running, and what keeps it alive" },
  { name: "job", usage: "job <action> …", summary: "cancel, list, redeliver or restart a running round" },
  { name: "schedule", usage: "schedule [create|list|cancel] …", summary: "queue one round for a later moment" },
  { name: "loop", usage: "loop <action> …", summary: "a prompt on a clock, a fresh session every round" },
  { name: "restart", usage: "restart [status|cancel] …", summary: "restart every daemon once its rounds are done" },
  { name: "service", usage: "service <install|uninstall|status>", summary: "the trigger that keeps the daemon alive: install, uninstall or status" },
  { name: "thread", usage: "thread read …", summary: "read the thread this round belongs to" },
  { name: "notice", usage: "notice <emit|get> …", summary: "post a notice, or read one back by id" },
  { name: "soul", usage: "soul <action> …", summary: "identities by name: list, show, set, delete, load, unload" },
  { name: "conversation", usage: "conversation <action> …", summary: "this conversation's context: reload it, or read what it holds" },
  { name: "stall", usage: "stall …", summary: "gone; use `job cancel` / `job restart`" },
];

// The option surface is declared once, here, and both the dispatcher and the argv
// entry points parse with it: one `--flag <value>` cannot be a string in one path and
// a boolean in the other.
export const FAMILIES = {
  job: {
    page: jobHelp,
    actions: ["cancel", "list", "redeliver", "restart"],
    options: [["--key <k>", "the conversation key"], ["--job <id>", "the job id"]],
  },
  schedule: {
    page: scheduleHelp,
    actions: ["create", "list", "cancel"],
    defaultAction: "create",
    options: [
      ["--name <n>", "the schedule's name, unique for good"],
      ["--in <dur>", "when it is due, counted from now"],
      ["--at <iso>", "when it is due, as a timestamp"],
      ["--grace <dur>", "how long a due round may wait for the thread"],
      ["--join", "steer into a round already running at that moment"],
    ],
  },
  loop: {
    page: loopHelp,
    actions: ["create", "list", "show", "update", "pause", "resume", "delete", "run", "log", "show-run", "doctor"],
    options: [
      ["--slug <name>", "the id becomes <name>-slack"],
      ["--bot <id>", "the bot that runs and posts this loop"],
      ["--cron <expr>", "five fields: min hour dom mon dow"],
      ["--title <text>", "the name in each message header"],
      ["--limit <n>", "how many rounds to print"],
      ["--every <dur>", "removed: a loop needs a cron expression"],
      ["--at <iso>", "removed: a loop needs a cron expression"],
      ["--thread <ts>", "removed: a loop posts into its own thread"],
      ["--no-thread", "removed: a loop posts into its own thread"],
      ["--prompt-file <path>", "removed: the prompt is <configDir>/prompts/loops/<id>/prompt.md"],
      ["--prompt <text>", "removed: the prompt is <configDir>/prompts/loops/<id>/prompt.md"],
      ["--allow-inline", "removed: the prompt is <configDir>/prompts/loops/<id>/prompt.md"],
      ["--all", "removed: list already shows every loop; a deleted loop is gone"],
    ],
  },
  restart: {
    page: restartHelp,
    actions: ["status", "cancel"],
    defaultAction: "restart",
    options: [
      ["--wait <dur>", "how long a request may wait, 0 waits with no deadline"],
      ["--reason <text>", "the reason, carried into the notice"],
      ["--no-trigger", "restart even without an installed trigger: something else must pull the daemon back"],
    ],
  },
  service: {
    page: serviceHelp,
    actions: ["install", "uninstall", "status"],
    options: [],
  },
  thread: {
    page: threadHelp,
    actions: ["read"],
    options: [
      ["--channel <id>", "the channel, defaults to AGENT_RELAY_CHANNEL"],
      ["--thread <ts>", "the thread, defaults to AGENT_RELAY_THREAD"],
      ["--bot <id>", "whose cursors, defaults to AGENT_RELAY_BOT"],
      ["--through <ts>", "read up to and including this message"],
      ["--all", "read the whole cached thread, ignoring this bot's cursor"],
    ],
  },
  notice: {
    page: noticeHelp,
    actions: ["emit", "get"],
    options: [
      ["--text <text>", "the body: inline, `-` for stdin, `@path` for a file"],
      ["--title <text>", "the line above the body"],
      ["--channel <group|channel-id>", "where it lands"],
      ["--thread <ts>", "the thread to answer, when there is one"],
    ],
  },
  soul: {
    page: soulHelp,
    actions: ["set", "list", "show", "delete", "load", "unload"],
    options: [
      ["--name <n>", "the soul's address, unique among souls"],
      ["--content <text>", "the body: inline, `-` for stdin, `@path` for a file"],
    ],
  },
  conversation: {
    page: conversationHelp,
    actions: ["reload", "status"],
    options: [],
  },
};

// commander reports these; the CLI's own table stays 0/1/2/3.
export const EXIT_CODES = {
  // `-h` arrives as helpDisplayed; asking for the page from the body as help.
  "commander.help": 0,
  "commander.helpDisplayed": 0,
  "commander.version": 0,
  "commander.unknownOption": 3,
  "commander.unknownCommand": 3,
  "commander.missingArgument": 3,
  "commander.excessArguments": 3,
  "commander.invalidArgument": 3,
};

export function indexHelp() {
  const lines = [
    "agent-relay — the relay daemon that routes Slack to agent sessions",
    "",
    "usage:",
    ...COMMANDS.map(({ usage }) => `  agent-relay ${usage}`),
    "",
    "commands:",
    ...COMMANDS.map(({ name, summary }) => `  ${name.padEnd(10)} ${summary}`),
    "",
    "detail:",
    "  agent-relay <command> --help    that command's actions, flags and one example",
  ];
  return `${lines.join("\n")}\n`;
}

// The three commands with no actions of their own still answer -h themselves.
const SIMPLE_PAGES = {
  serve: [
    "agent-relay serve — one platform's daemon, in the foreground",
    "",
    "usage:",
    "  agent-relay serve",
    "",
    "  a supervisor starts it and restarts it; the CLI never does",
    "  AGENT_RELAY_PLATFORM is the same platform, spelled where a daemon reads it",
    "",
  ].join("\n"),
  up: [
    "agent-relay up — start the daemon if it is not already running",
    "",
    "usage:",
    "  agent-relay up",
    "",
    "  with a supervisor installed (`service install`), it starts the service;",
    "  without one, it detaches a serve of its own and waits for the pid lock",
    "  already running: prints `already running (pid N)`, exit 0",
    "",
  ].join("\n"),
  down: [
    "agent-relay down — stop the daemon, flushing on the way out",
    "",
    "usage:",
    "  agent-relay down",
    "",
    "  with a supervisor installed, the supervisor stops it (SIGTERM, which flushes);",
    "  without one, the daemon is asked to flush and exit; SIGTERM only on timeout",
    "  not running: prints `not running`, exit 0",
    "",
  ].join("\n"),
  status: [
    "agent-relay status — is the daemon running, and what keeps it alive",
    "",
    "usage:",
    "  agent-relay status",
    "",
    "  the pid lock is process identity, not state; the restart slot asks the daemon",
    "  exit 0 when running, 1 when not",
    "",
  ].join("\n"),
  stall: [
    "agent-relay stall — gone",
    "",
    "usage:",
    "  agent-relay stall …    refused: unknown-command",
    "",
    "  handle a stall notice with `job cancel <id>` or `job restart <id>`",
    "",
  ].join("\n"),
};

export function flagsFromOpts(opts = {}) {
  const flags = {};
  for (const [key, value] of Object.entries(opts)) {
    if (value === undefined) continue;
    // `--no-thread` arrives as thread=false; the bodies still speak dashed flag names.
    if (key === "thread" && value === false) {
      flags["no-thread"] = true;
      continue;
    }
    if (value === false) {
      flags[`no-${key}`] = true;
      continue;
    }
    flags[key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)] = value;
  }
  return flags;
}

function addFamily(program, name, { run, capture } = {}) {
  const spec = FAMILIES[name];
  const command = program.command(name);
  command.argument("[action]", spec.actions.join("|"));
  // Anything after the action belongs to that action, including nothing at all; the
  // action itself is checked by the body against its own whitelist.
  command.allowExcessArguments(true);
  for (const [flags, description] of spec.options) command.option(flags, description ?? "");
  command.configureHelp({ formatHelp: () => spec.page() });
  command.action(function (action) {
    const verb = typeof action === "string" ? action : "";
    // No action and no default: the command was asked a question, so answer it and
    // exit 0 instead of refusing. `schedule` and `restart` do have a default.
    if (!verb && !spec.defaultAction) return this.help({ error: false });
    const positional = Array.isArray(this.args) ? this.args.slice(1) : [];
    const parsed = { verb, positional, flags: flagsFromOpts(this.opts()) };
    if (capture) {
      capture(parsed);
      return;
    }
    return run?.(parsed);
  });
  return command;
}

export function createProgram({ run = {}, capture = null, stdout = process.stdout, stderr = process.stderr, version = "" } = {}) {
  const program = new Command("agent-relay")
    .helpCommand(false)
    .showHelpAfterError(HELP_HINT)
    .configureOutput({ writeOut: (text) => stdout.write(text), writeErr: (text) => stderr.write(text) })
    .configureHelp({ formatHelp: () => indexHelp() });
  if (version) program.version(version);
  program.exitOverride();
  // A bare `agent-relay` asks a question, it does not fail: the index page, exit 0.
  // A word that is not a command reads as an unknown verb, which is what it is.
  program.allowExcessArguments(true);
  program.action(function () {
    // `this.args` holds the operands the root took; anything there is a command it
    // does not know.
    const operands = Array.isArray(this.args) ? this.args.filter((word) => typeof word === "string" && word) : [];
    if (operands.length) return refuse("unknown-verb");
    return this.help({ error: false });
  });
  for (const name of Object.keys(FAMILIES)) addFamily(program, name, { run: run[name], capture: capture === name ? (parsed) => captureResult(program, parsed) : null });
  if (!capture) {
    program
      .command("serve")
      // An older unit file still passes the platform name; it is one platform, so the
      // word is ignored instead of making a boot fail after an upgrade.
      .allowExcessArguments(true)
      .configureHelp({ formatHelp: () => SIMPLE_PAGES.serve })
      .action(() => run.serve?.({ verb: "serve", positional: [], flags: {} }));
    for (const name of ["up", "down", "status"]) {
      program
        .command(name)
        .allowExcessArguments(true)
        .configureHelp({ formatHelp: () => SIMPLE_PAGES[name] })
        .action(() => run[name]?.({ verb: name, positional: [], flags: {} }));
    }
    program
      .command("stall")
      .allowExcessArguments(true)
      .argument("[args...]")
      .configureHelp({ formatHelp: () => SIMPLE_PAGES.stall })
      .action(() => run.stall?.());
  }
  return program;
}

function captureResult(program, parsed) {
  program.captured = parsed;
}

// The argv entry points (`handleJobCommand(["list", …])`) parse through the same tree,
// so a flag that the dispatcher declares is the only flag they accept.
export function parseFamily(name, rest = []) {
  const program = createProgram({ capture: name });
  try {
    program.parse([name, ...rest], { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    process.exitCode = EXIT_CODES[error.code] ?? 3;
    return null;
  }
  return program.captured ?? { verb: "", positional: [], flags: {} };
}

export async function runMain(argv, run, io = {}) {
  const program = createProgram({ run, ...io });
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    process.exitCode = EXIT_CODES[error.code] ?? 3;
  }
}
