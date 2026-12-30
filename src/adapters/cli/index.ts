import { ServeCommand } from "./commands/serve.ts";
import { up, down, status, service } from "./commands/service.ts";
import { job, schedule, stall } from "./commands/jobs.ts";
import { loop } from "./commands/loops.ts";
import { restart } from "./commands/restart.ts";
import { thread } from "./commands/threads.ts";
import { notice } from "./commands/notices.ts";
import { soul } from "./commands/souls.ts";
import { conversation } from "./commands/conversations.ts";
import { Command, CommanderError } from "commander";
import { HELP_HINT } from "./refuse.ts";
import { ioOf, refuse, type CliIo } from "./io.ts";
import { errorCode } from "../../domain/shared/errors.ts";
import type { RelayConfig } from "../../application/contracts/config.ts";
import { addOne, EXIT_CODES, type CliCommand, type ProgramWithCapture } from "./engine.ts";
import type { CommandDeps, DaemonStarter } from "./types.ts";

export const COMMANDS: CliCommand[] = [
  new ServeCommand(),
  up,
  down,
  status,
  job,
  schedule,
  loop,
  restart,
  service,
  thread,
  notice,
  soul,
  conversation,
  stall,
];

export type { CliCommand };

type ActionCommand = Command & { args?: string[]; opts(): Record<string, unknown> };

export interface CliOptions {
  config?: RelayConfig;
  startDaemon?: DaemonStarter;
  io?: Partial<CliIo>;
  version?: string;
  history?: CommandDeps["history"];
  legacyImport?: CommandDeps["legacyImport"];
  identity?: CommandDeps["identity"];
}

export class Cli {
  private readonly options: CliOptions;
  private readonly resolvedIo: CliIo;

  constructor(options: CliOptions = {}) {
    this.options = options;
    this.resolvedIo = ioOf({ io: options.io });
  }

  index(): string {
    const lines = [
      "agent-relay — the relay daemon that routes Slack to agent sessions",
      "",
      "usage:",
      ...COMMANDS.map((command) => `  agent-relay ${command.usage}`),
      "",
      "commands:",
      ...COMMANDS.map((command) => `  ${command.name.padEnd(10)} ${command.summary}`),
      "",
      "detail:",
      "  agent-relay <command> --help    that command's actions, flags and one example",
    ];
    return `${lines.join("\n")}\n`;
  }

  program(): ProgramWithCapture {
    const { config, startDaemon, version } = this.options;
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
    const deps: CommandDeps = {
      ...(startDaemon ? { startDaemon } : {}),
      ...(this.options.history ? { history: this.options.history } : {}),
      ...(this.options.legacyImport ? { legacyImport: this.options.legacyImport } : {}),
      ...(this.options.identity ? { identity: this.options.identity } : {}),
    };
    for (const command of COMMANDS) {
      addOne(program, command, { config, deps, io: this.resolvedIo });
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
