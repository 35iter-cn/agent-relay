/** The relay's own configuration surface: config.json keys plus the paths derived from them. */

/** The one adapter this relay serves. It is the boundary name on disk and on the command line. */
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
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const GROUP_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;

export function groupChannel(
  config: { groups?: GroupConfig[] } | null | undefined,
  group: unknown,
) {
  const groups: GroupConfig[] = Array.isArray(config?.groups) ? config.groups : [];
  const fallback = groups[0] ?? null;
  const name = String(group ?? "").trim();
  if (!name) return { channel: fallback?.channel ?? null, group: fallback?.name ?? null };
  if (!GROUP_PATTERN.test(name)) return { refused: "bad-group" };
  const hit = groups.find((entry) => entry.name === name);
  if (hit) return { channel: hit.channel, group: hit.name };
  return { channel: fallback?.channel ?? null, group: fallback?.name ?? null, unmapped: name };
}
