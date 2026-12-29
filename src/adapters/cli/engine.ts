import { Command, CommanderError } from "commander";
import { HELP_HINT } from "./refuse.ts";
import { ioOf, type CliIo } from "./io.ts";
import { errorCode } from "../../domain/shared/errors.ts";
import type { RelayConfig } from "../../application/contracts/config.ts";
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

export type ProgramWithCapture = Command & { captured?: ParsedCommand };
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

  abstract run(parsed: ParsedCommand, config: RelayConfig, deps: CommandDeps): unknown;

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

  async handle(rest: string[], config: RelayConfig, deps: CommandDeps = {}): Promise<unknown> {
    const parsed = this.parse(rest, deps);
    if (!parsed) return undefined;
    return this.run(parsed, config, deps);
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
  deps?: CommandDeps;
  capture?: boolean;
  io: CliIo;
}

export function addOne(
  program: ProgramWithCapture,
  command: CliCommand,
  { config, deps, capture = false, io }: AddContext,
): Command {
  const node = program.command(command.name);
  const invoke = (parsed: ParsedCommand): Promise<void> | undefined => {
    const result = command.run(parsed, config as RelayConfig, {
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
