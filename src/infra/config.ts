import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { log as defaultLog } from "./shared/log.ts";
import { DEFAULT_WORKER_BIN } from "./shared/limits.ts";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

export const CONFIG_FILE = "config.json";
export const PACKAGE_DIR = resolve(SRC_DIR, "..", "..");
export const LOOP_DOC = join(PACKAGE_DIR, "docs", "loop-prompts.md");
export const MIGRATE_STATE_COMMAND = `bun ${resolve(SRC_DIR, "..", "..", "scripts", "migrate-state-sqlite.mjs")}`;

/** The one adapter this relay serves. It is the boundary name on disk and on the command line. */
export const PLATFORM = "slack";

export const BOT_ID_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;
export const GROUP_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;
export const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;

const TOP_KEYS = new Set(["bots", "groups"]);
const BOT_KEYS = new Set(["name", "icon", "appToken", "botToken", "botUser", "agent"]);
const GROUP_KEYS = new Set(["name", "channel"]);

function isPlainObject(value: unknown): boolean {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanEmoji(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^:|:$/g, "") : "";
}

export function normalizeConfig(raw: any, { defaultAgent = DEFAULT_WORKER_BIN }: { defaultAgent?: string } = {}) {
  const problems = [];
  if (!isPlainObject(raw)) return { bots: {}, groups: [], problems: ["config: expected an object"] };

  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) problems.push(`config.${key}: unknown key`);
  }

  const bots: Record<string, any> = {};
  if (!Array.isArray(raw.bots)) {
    problems.push("bots: expected an array");
  } else if (!raw.bots.length) {
    problems.push("bots: at least one bot required");
  } else {
    raw.bots.forEach((entry: any, index: number) => {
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
        if (typeof entry.agent !== "string" || !entry.agent.trim()) problems.push(`${label}.agent: expected a non-empty string`);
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

  const groups: any[] = [];
  const groupNames = new Set();
  if (!Array.isArray(raw.groups)) {
    problems.push("groups: expected an array");
  } else if (!raw.groups.length) {
    problems.push("groups: at least one group required");
  } else {
    raw.groups.forEach((entry: any, index: number) => {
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

  return { bots, groups, problems };
}

export function groupChannel(config: any, group: unknown) {
  const groups = Array.isArray(config?.groups) ? config.groups : [];
  const fallback = groups[0] ?? null;
  const name = String(group ?? "").trim();
  if (!name) return { channel: fallback?.channel ?? null, group: fallback?.name ?? null };
  if (!GROUP_PATTERN.test(name)) return { refused: "bad-group" };
  const hit = groups.find((entry: any) => entry.name === name);
  if (hit) return { channel: hit.channel, group: hit.name };
  return { channel: fallback?.channel ?? null, group: fallback?.name ?? null, unmapped: name };
}

export function readConfigFile(file: string) {
  if (!existsSync(file)) return { file, missing: true };
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { file, problem: `bad-config: ${String(error instanceof Error ? error.message : error)}` };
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
  const cwd = env.AGENT_RELAY_WORKDIR ?? join(home, "code");
  const file = join(configDir, CONFIG_FILE);
  const loaded = readConfigFile(file);
  const normalized = loaded.config ? normalizeConfig(loaded.config) : { bots: {}, groups: [], problems: [] };
  const problem = loaded.missing
    ? `missing-config: ${file}`
    : loaded.problem ?? (normalized.problems.length ? `bad-config: ${normalized.problems.join("; ")}` : null);
  return {
    home,
    cwd,
    configDir,
    configFile: file,
    config: loaded.config ?? null,
    configProblem: problem,
    bots: normalized.bots,
    groups: normalized.groups,
    logDir: join(configDir, "logs"),
    promptsDir: join(SRC_DIR, "prompts"),
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    loopHistoryDir: join(configDir, "loops"),
    cli: "agent-relay",
    stateFile: () => join(configDir, `relay-${PLATFORM}.json`),
    stateDb: () => join(configDir, `relay-${PLATFORM}.db`),
    commandDir: () => join(configDir, `relay-${PLATFORM}.cmd`),
    log: defaultLog,
  };
}
