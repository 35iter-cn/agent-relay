/** The relay's own configuration surface: config.json keys plus the paths derived from them. */

export type Log = (...args: unknown[]) => void;

/** The one adapter this relay serves. It is the boundary name on disk and on the command line. */
export const PLATFORM = "slack";

export interface BotConfig {
  name: string;
  appToken: string;
  botToken: string;
  botUser: string;
  agent: string;
  icon?: string;
  botId?: string;
  workspace?: string;
  teamId?: string;
}

export interface GroupConfig {
  name: string;
  channel: string;
}

export interface RelayConfig {
  home: string;
  cwd: string;
  configDir: string;
  configFile: string;
  config: Record<string, unknown> | null;
  configProblem: string | null;
  bots: Record<string, BotConfig>;
  groups: GroupConfig[];
  logDir: string;
  promptsDir: string;
  userPromptsDir: string;
  uploadsDir: string;
  loopHistoryDir: string;
  cli: string;
  stateDb: () => string;
  commandDir: () => string;
  log: Log;
}
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}
