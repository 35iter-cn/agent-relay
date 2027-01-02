export const PLATFORM = "slack";

export type SlackFormat = "markdown" | "rich_text";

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
  workspaceUrl?: string;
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
  autoUpgrade?: boolean;
  slackFormat: SlackFormat;
  logDir: string;
  promptsDir: string;
  userPromptsDir: string;
  uploadsDir: string;
  loopHistoryDir: string;
  cli: string;
  stateDb: () => string;
  commandDir: () => string;
}
