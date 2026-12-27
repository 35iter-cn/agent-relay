import { Command, CommanderError } from "commander";
import { HELP_HINT } from "./refuse.ts";
import { ioOf, refuse, type CliIo } from "./io.ts";
import { errorCode } from "../../domain/shared/errors.ts";
import type { Log, RelayConfig } from "../../application/contracts/config.ts";
import type { CliFlags, CommandDeps, ParsedCommand } from "./types.ts";

export const EXIT_CODES: Record<string, number> = {
  "commander.help": 0,
  "commander.helpDisplayed": 0,
  "commander.version": 0,
  "commander.unknownOption": 3,
  "commander.unknownCommand": 3,
  "commander.missingArgument": 3,
  "commander.excessArguments": 3,
  "commander.invalidArgument": 3,
};

export interface CommandMeta {
  name: string;
  usage: string;
  summary: string;
  page: string | (() => string);
  actions?: string[];
  options?: Array<[string, string?]>;
  defaultAction?: boolean;
}

type ProgramWithCapture = Command & { captured?: ParsedCommand };
type ActionCommand = Command & { args?: string[]; opts(): Record<string, unknown> };

export abstract class CliCommand {
  readonly name: string;
  readonly usage: string;
  readonly summary: string;
  readonly page: string | (() => string);
  readonly actions?: string[];
  readonly options?: Array<[string, string?]>;
  readonly defaultAction?: boolean;

  protected constructor(meta: CommandMeta) {
    this.name = meta.name;
    this.usage = meta.usage;
    this.summary = meta.summary;
    this.page = meta.page;
    this.actions = meta.actions;
    this.options = meta.options;
    this.defaultAction = meta.defaultAction;
  }

  pageText(): string {
    return typeof this.page === "function" ? this.page() : this.page;
  }

  abstract run(parsed: ParsedCommand, config: RelayConfig, log: Log, deps: CommandDeps): unknown;

  parse(rest: string[] = [], deps: CommandDeps = {}): ParsedCommand | null {
    const io = ioOf(deps);
    const program = new Command("agent-relay")
      .helpCommand(false)
      .showHelpAfterError(HELP_HINT)
      .configureOutput({
        writeOut: (text) => io.stdout.write(text),
        writeErr: (text) => io.stderr.write(text),
      }) as ProgramWithCapture;
    program.exitOverride();
    program.allowExcessArguments(true);
    addOne(program, this, { io, capture: true });
    try {
      program.parse([this.name, ...rest], { from: "user" });
    } catch (error) {
      if (!(error instanceof CommanderError)) throw error;
      io.setExitCode(EXIT_CODES[errorCode(error) ?? ""] ?? 3);
      return null;
    }
    return program.captured ?? { verb: "", positional: [], flags: {} };
  }

  async handle(
    rest: string[],
    config: RelayConfig,
    log: Log,
    deps: CommandDeps = {},
  ): Promise<unknown> {
    const parsed = this.parse(rest, deps);
    if (!parsed) return undefined;
    return this.run(parsed, config, log, deps);
  }
}

function flagsFromOpts(opts: Record<string, unknown> = {}): CliFlags {
  const flags: CliFlags = {};
  for (const [key, value] of Object.entries(opts)) {
    if (value === undefined) continue;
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

interface AddContext {
  config?: RelayConfig;
  log?: Log;
  deps?: CommandDeps;
  capture?: boolean;
  io: CliIo;
}

function addOne(
  program: ProgramWithCapture,
  command: CliCommand,
  { config, log, deps, capture = false, io }: AddContext,
): Command {
  const node = program.command(command.name);
  const invoke = (parsed: ParsedCommand): Promise<void> | undefined => {
    const result = command.run(parsed, config as RelayConfig, log as Log, {
      ...(deps ?? {}),
      io,
    });
    if (result == null) return undefined;
    return Promise.resolve(result).then(() => undefined);
  };
  if (command.actions) {
    node.argument("[action]", command.actions.join("|"));
    node.allowExcessArguments(true);
    for (const [flags, description] of command.options ?? []) node.option(flags, description ?? "");
    node.configureHelp({ formatHelp: () => command.pageText() });
    node.action(function (this: ActionCommand, action: unknown) {
      const verb = typeof action === "string" ? action : "";
      if (!verb && !command.defaultAction) return this.help({ error: false });
      const positional = Array.isArray(this.args) ? this.args.slice(1) : [];
      const parsed = { verb, positional, flags: flagsFromOpts(this.opts()) };
      if (capture) {
        program.captured = parsed;
        return;
      }
      return invoke(parsed);
    });
    return node;
  }
  node.allowExcessArguments(true);
  node.configureHelp({ formatHelp: () => command.pageText() });
  node.action(function (this: ActionCommand) {
    const parsed = { verb: command.name, positional: [], flags: {} };
    if (capture) {
      program.captured = parsed;
      return;
    }
    return invoke(parsed);
  });
  return node;
}

export interface CliOptions {
  commands: CliCommand[];
  config: RelayConfig;
  log: Log;
  deps?: CommandDeps;
  io?: Partial<CliIo>;
  version?: string;
}

export class Cli {
  readonly commands: CliCommand[];
  private readonly options: CliOptions;
  private readonly resolvedIo: CliIo;

  constructor(options: CliOptions) {
    this.options = options;
    this.commands = options.commands;
    this.resolvedIo = ioOf({ io: options.io ?? options.deps?.io });
  }

  index(): string {
    const lines = [
      "agent-relay — the relay daemon that routes Slack to agent sessions",
      "",
      "usage:",
      ...this.commands.map((command) => `  agent-relay ${command.usage}`),
      "",
      "commands:",
      ...this.commands.map((command) => `  ${command.name.padEnd(10)} ${command.summary}`),
      "",
      "detail:",
      "  agent-relay <command> --help    that command's actions, flags and one example",
    ];
    return `${lines.join("\n")}\n`;
  }

  program(): ProgramWithCapture {
    const { config, log, deps, version } = this.options;
    const program = new Command("agent-relay")
      .helpCommand(false)
      .showHelpAfterError(HELP_HINT)
      .configureOutput({
        writeOut: (text) => this.resolvedIo.stdout.write(text),
        writeErr: (text) => this.resolvedIo.stderr.write(text),
      })
      .configureHelp({ formatHelp: () => this.index() }) as ProgramWithCapture;
    if (version) program.version(version);
    program.exitOverride();
    program.allowExcessArguments(true);
    const resolvedIo = this.resolvedIo;
    program.action(function (this: ActionCommand) {
      const operands = Array.isArray(this.args)
        ? this.args.filter((word: unknown) => typeof word === "string" && word)
        : [];
      if (operands.length) return refuse("unknown-verb", { io: resolvedIo });
      return this.help({ error: false });
    });
    for (const command of this.commands) {
      addOne(program, command, { config, log, deps, io: this.resolvedIo });
    }
    return program;
  }

  async run(argv: string[]): Promise<void> {
    const program = this.program();
    try {
      await program.parseAsync(argv, { from: "user" });
    } catch (error) {
      if (!(error instanceof CommanderError)) throw error;
      this.resolvedIo.setExitCode(EXIT_CODES[errorCode(error) ?? ""] ?? 3);
    }
  }
}
