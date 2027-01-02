import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_WORKER_BIN } from "../../shared/limits.ts";
import { GROUP_PATTERN, PLATFORM, groupChannel } from "./types.ts";
import type { BotConfig, GroupConfig, SlackFormat } from "./types.ts";
export { groupChannel };
import { BOT_ID_PATTERN } from "../../shared/patterns.ts";
import { errorMessage } from "../../shared/errors.ts";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

export const CONFIG_FILE = "config.json";
export const PACKAGE_DIR = resolve(SRC_DIR, "..", "..", "..");
export const LOOP_DOC = join(PACKAGE_DIR, "docs", "loop-prompts.md");

export const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;

const TOP_KEYS = new Set(["bots", "groups", "autoUpgrade", "workdir", "slackFormat"]);
const SLACK_FORMATS = new Set(["markdown", "rich_text"]);
const BOT_KEYS = new Set(["name", "icon", "appToken", "botToken", "botUser", "agent"]);
const GROUP_KEYS = new Set(["name", "channel"]);

function isHomeRelative(value: string): boolean {
  return value === "~" || value.startsWith("~/") || value.startsWith(`~${sep}`);
}

function workdirOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const dir = value.trim();
  return dir && (isAbsolute(dir) || isHomeRelative(dir)) ? dir : null;
}

function resolveWorkdir(home: string, workdir: string | null): string {
  if (!workdir) return join(home, "code");
  return isHomeRelative(workdir) ? join(home, workdir.slice(1)) : workdir;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanEmoji(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^:|:$/g, "") : "";
}

export function normalizeConfig(
  raw: unknown,
  { defaultAgent = DEFAULT_WORKER_BIN }: { defaultAgent?: string } = {},
): {
  bots: Record<string, BotConfig>;
  groups: GroupConfig[];
  autoUpgrade: boolean;
  slackFormat: SlackFormat;
  workdir: string | null;
  problems: string[];
} {
  const problems: string[] = [];
  if (!isPlainObject(raw))
    return {
      bots: {},
      groups: [],
      autoUpgrade: true,
      slackFormat: "rich_text",
      workdir: null,
      problems: ["config: expected an object"],
    };

  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) problems.push(`config.${key}: unknown key`);
  }

  if (raw.autoUpgrade !== undefined && typeof raw.autoUpgrade !== "boolean")
    problems.push("config.autoUpgrade: expected a boolean");
  const autoUpgrade = raw.autoUpgrade !== false;
  if (
    raw.slackFormat !== undefined &&
    (typeof raw.slackFormat !== "string" || !SLACK_FORMATS.has(raw.slackFormat))
  )
    problems.push('config.slackFormat: expected "markdown" or "rich_text"');
  const slackFormat: SlackFormat = raw.slackFormat === "markdown" ? "markdown" : "rich_text";

  const workdir = workdirOf(raw.workdir);
  if (raw.workdir !== undefined && !workdir)
    problems.push("config.workdir: expected an absolute or ~/ path");

  const bots: Record<string, BotConfig> = {};
  if (!Array.isArray(raw.bots)) {
    problems.push("bots: expected an array");
  } else if (!raw.bots.length) {
    problems.push("bots: at least one bot required");
  } else {
    const botEntries = raw.bots as unknown[];
    botEntries.forEach((entry: unknown, index: number) => {
      const tag = `bots[${index}]`;
      if (!isPlainObject(entry)) {
        problems.push(`${tag}: expected an object`);
        return;
      }
      const rawName = typeof entry.name === "string" ? entry.name.trim() : "";
      const label = rawName ? `bots.${rawName}` : tag;
      if (!rawName) problems.push(`${label}.name: required`);
      else if (!BOT_ID_PATTERN.test(rawName)) problems.push(`${label}.name: invalid bot name`);
      else if (bots[rawName]) problems.push(`${label}.name: duplicate bot name`);
      for (const key of Object.keys(entry)) {
        if (!BOT_KEYS.has(key)) problems.push(`${label}.${key}: unknown key`);
      }
      const appToken = typeof entry.appToken === "string" ? entry.appToken.trim() : "";
      const botToken = typeof entry.botToken === "string" ? entry.botToken.trim() : "";
      const botUser = typeof entry.botUser === "string" ? entry.botUser.trim() : "";
      if (!appToken) problems.push(`${label}.appToken: required`);
      if (!botToken) problems.push(`${label}.botToken: required`);
      if (!botUser) problems.push(`${label}.botUser: required`);
      let agent = defaultAgent;
      if (entry.agent !== undefined) {
        if (typeof entry.agent !== "string" || !entry.agent.trim())
          problems.push(`${label}.agent: expected a non-empty string`);
        else agent = entry.agent.trim();
      }
      let icon = "";
      if (entry.icon !== undefined) {
        if (typeof entry.icon !== "string") problems.push(`${label}.icon: expected a string`);
        else icon = cleanEmoji(entry.icon);
      }
      if (!rawName || !BOT_ID_PATTERN.test(rawName) || bots[rawName]) return;
      bots[rawName] = {
        name: rawName,
        appToken,
        botToken,
        botUser,
        agent,
        ...(icon ? { icon } : {}),
      };
    });
  }

  const groups: GroupConfig[] = [];
  const groupNames = new Set();
  if (!Array.isArray(raw.groups)) {
    problems.push("groups: expected an array");
  } else if (!raw.groups.length) {
    problems.push("groups: at least one group required");
  } else {
    const groupEntries = raw.groups as unknown[];
    groupEntries.forEach((entry: unknown, index: number) => {
      const tag = `groups[${index}]`;
      if (!isPlainObject(entry)) {
        problems.push(`${tag}: expected an object`);
        return;
      }
      const rawName = typeof entry.name === "string" ? entry.name.trim() : "";
      const label = rawName ? `groups.${rawName}` : tag;
      if (!rawName) problems.push(`${label}.name: required`);
      else if (!GROUP_PATTERN.test(rawName)) problems.push(`${label}.name: invalid group name`);
      else if (groupNames.has(rawName)) problems.push(`${label}.name: duplicate group name`);
      for (const key of Object.keys(entry)) {
        if (!GROUP_KEYS.has(key)) problems.push(`${label}.${key}: unknown key`);
      }
      const channel = typeof entry.channel === "string" ? entry.channel.trim() : "";
      if (!channel) problems.push(`${label}.channel: required`);
      else if (!CHANNEL_ID.test(channel)) problems.push(`${label}.channel: not a channel id`);
      if (!rawName || !GROUP_PATTERN.test(rawName) || groupNames.has(rawName)) return;
      groupNames.add(rawName);
      groups.push({ name: rawName, channel });
    });
  }

  return { bots, groups, autoUpgrade, slackFormat, workdir, problems };
}

export function readConfigFile(file: string) {
  if (!existsSync(file)) return { file, missing: true };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { file, problem: `bad-config: ${errorMessage(error)}` };
  }
  if (!isPlainObject(raw)) return { file, problem: "bad-config: not-an-object" };
  return { file, config: raw };
}

export function configDirOf(env: NodeJS.ProcessEnv = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  return env.AGENT_RELAY_CONFIG_DIR ?? join(home, ".config/agent-relay");
}

export function createConfig({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const configDir = configDirOf(env);
  const file = join(configDir, CONFIG_FILE);
  const loaded = readConfigFile(file);
  const normalized = loaded.config
    ? normalizeConfig(loaded.config)
    : {
        bots: {},
        groups: [],
        autoUpgrade: true,
        slackFormat: "rich_text" as SlackFormat,
        workdir: null,
        problems: [],
      };
  const cwd = resolveWorkdir(home, normalized.workdir);
  const problem = loaded.missing
    ? `missing-config: ${file}`
    : (loaded.problem ??
      (normalized.problems.length ? `bad-config: ${normalized.problems.join("; ")}` : null));
  return {
    home,
    cwd,
    configDir,
    configFile: file,
    config: loaded.config ?? null,
    configProblem: problem,
    bots: normalized.bots,
    groups: normalized.groups,
    autoUpgrade: normalized.autoUpgrade,
    slackFormat: normalized.slackFormat,
    logDir: join(configDir, "logs"),
    promptsDir: join(SRC_DIR, "..", "prompts"),
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    loopHistoryDir: join(configDir, "loops"),
    cli: "agent-relay",
    stateDb: () => join(configDir, `relay-${PLATFORM}.db`),
    commandDir: () => join(configDir, `relay-${PLATFORM}.cmd`),
  };
}
