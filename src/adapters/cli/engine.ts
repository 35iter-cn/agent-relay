import { Command, CommanderError } from "commander";
import { HELP_HINT } from "./refuse.ts";
import { ioOf, refuse, type CliIo } from "./io.ts";
import { errorCode } from "../../domain/shared/errors.ts";
import type { Log, RelayConfig } from "../../application/contracts/config.ts";
import type { CliFlags, CommandDeps, CommandDescriptor, ParsedCommand } from "./types.ts";

// The engine knows no individual command: it is handed a list of descriptors, each one
// carrying everything about its command (page, actions, options, handler). Two pages and
// no third — the index below, and one page per command — and an action is a positional
// argument, never a subcommand, so the tree has exactly two levels.
export const EXIT_CODES: Record<string, number> = {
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

function flagsFromOpts(opts: Record<string, unknown> = {}): CliFlags {
  const flags: CliFlags = {};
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

function descriptorPage(descriptor: CommandDescriptor): string {
  return typeof descriptor.page === "function" ? descriptor.page() : descriptor.page;
}

export function indexHelp(descriptors: CommandDescriptor[]): string {
  const lines = [
    "agent-relay — the relay daemon that routes Slack to agent sessions",
    "",
    "usage:",
    ...descriptors.map(({ usage }) => `  agent-relay ${usage}`),
    "",
    "commands:",
    ...descriptors.map(({ name, summary }) => `  ${name.padEnd(10)} ${summary}`),
    "",
    "detail:",
    "  agent-relay <command> --help    that command's actions, flags and one example",
  ];
  return `${lines.join("\n")}\n`;
}

interface AddCommandContext {
  config?: RelayConfig;
  log?: Log;
  deps?: CommandDeps;
  capture?: boolean | null;
  io: CliIo;
}

type ProgramWithCapture = Command & { captured?: ParsedCommand };

type ActionCommand = Command & { args?: string[]; opts(): Record<string, unknown> };

function addCommand(
  program: ProgramWithCapture,
  descriptor: CommandDescriptor,
  { config, log, deps, capture, io }: AddCommandContext,
): Command {
  const command = program.command(descriptor.name);
  const runDescriptor = (parsed: ParsedCommand): Promise<void> | undefined => {
    const result = descriptor.run?.(parsed, config as RelayConfig, log as Log, {
      ...(deps ?? {}),
      io,
    });
    if (result == null) return undefined;
    return Promise.resolve(result).then(() => undefined);
  };
  if (descriptor.actions) {
    command.argument("[action]", descriptor.actions.join("|"));
    // Anything after the action belongs to that action, including nothing at all; the
    // action itself is checked by the body against its own whitelist.
    command.allowExcessArguments(true);
    for (const [flags, description] of descriptor.options ?? [])
      command.option(flags, description ?? "");
    command.configureHelp({ formatHelp: () => descriptorPage(descriptor) });
    command.action(function (this: ActionCommand, action: unknown) {
      const verb = typeof action === "string" ? action : "";
      // No action and no default: the command was asked a question, so answer it and
      // exit 0 instead of refusing. `schedule` and `restart` do have a default.
      if (!verb && !descriptor.defaultAction) return this.help({ error: false });
      const positional = Array.isArray(this.args) ? this.args.slice(1) : [];
      const parsed = { verb, positional, flags: flagsFromOpts(this.opts()) };
      if (capture) {
        program.captured = parsed;
        return;
      }
      return runDescriptor(parsed);
    });
    return command;
  }
  command.allowExcessArguments(true);
  command.configureHelp({ formatHelp: () => descriptorPage(descriptor) });
  command.action(function (this: ActionCommand) {
    const parsed = { verb: descriptor.name, positional: [], flags: {} };
    if (capture) {
      program.captured = parsed;
      return;
    }
    return runDescriptor(parsed);
  });
  return command;
}

export interface CreateProgramOptions {
  descriptors: CommandDescriptor[];
  config?: RelayConfig;
  log?: Log;
  deps?: CommandDeps;
  capture?: string | null;
  stdout?: { write(text: string): unknown };
  stderr?: { write(text: string): unknown };
  io?: Partial<CliIo>;
  version?: string;
}

export function createProgram({
  descriptors,
  config,
  log,
  deps,
  capture = null,
  stdout,
  stderr,
  io,
  version = "",
}: CreateProgramOptions): ProgramWithCapture {
  const resolvedIo = ioOf({
    io: { ...(io ?? deps?.io ?? {}), ...(stdout ? { stdout } : {}), ...(stderr ? { stderr } : {}) },
  });
  const program = new Command("agent-relay")
    .helpCommand(false)
    .showHelpAfterError(HELP_HINT)
    .configureOutput({
      writeOut: (text) => resolvedIo.stdout.write(text),
      writeErr: (text) => resolvedIo.stderr.write(text),
    })
    .configureHelp({ formatHelp: () => indexHelp(descriptors) }) as ProgramWithCapture;
  if (version) program.version(version);
  program.exitOverride();
  // A bare `agent-relay` asks a question, it does not fail: the index page, exit 0.
  // A word that is not a command reads as an unknown verb, which is what it is.
  program.allowExcessArguments(true);
  program.action(function (this: ActionCommand) {
    // `this.args` holds the operands the root took; anything there is a command it
    // does not know.
    const operands = Array.isArray(this.args)
      ? this.args.filter((word: unknown) => typeof word === "string" && word)
      : [];
    if (operands.length) return refuse("unknown-verb", { io: resolvedIo });
    return this.help({ error: false });
  });
  for (const descriptor of descriptors) {
    addCommand(program, descriptor, {
      config,
      log,
      deps,
      capture: capture === descriptor.name ? true : null,
      io: resolvedIo,
    });
  }
  return program;
}

// The argv entry points (`handleJobCommand(["list", …])`) parse through the same tree the
// dispatcher builds, so a flag the command declares is the only flag it accepts.
export function parseCommand(
  descriptor: CommandDescriptor,
  rest: string[] = [],
  deps: CommandDeps = {},
): ParsedCommand | null {
  const io = ioOf(deps);
  const program = createProgram({ descriptors: [descriptor], capture: descriptor.name, io, deps });
  try {
    program.parse([descriptor.name, ...rest], { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    io.setExitCode(EXIT_CODES[errorCode(error) ?? ""] ?? 3);
    return null;
  }
  return program.captured ?? { verb: "", positional: [], flags: {} };
}

export interface RunMainOptions {
  config: RelayConfig;
  log: Log;
  deps?: CommandDeps;
  io?: Partial<CliIo>;
  version?: string;
}

export async function runMain(
  argv: string[],
  descriptors: CommandDescriptor[],
  options: RunMainOptions,
): Promise<void> {
  const io = ioOf(options);
  const program = createProgram({
    descriptors,
    config: options.config,
    log: options.log,
    version: options.version,
    io,
    deps: { ...(options.deps ?? {}), io },
  });
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    io.setExitCode(EXIT_CODES[errorCode(error) ?? ""] ?? 3);
  }
}
