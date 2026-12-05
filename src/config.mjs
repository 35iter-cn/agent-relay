import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { log as defaultLog } from "./shared/log.mjs";
import { configureTimeZone } from "./shared/time.mjs";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

export const CONFIG_FILE = "config.json";

// The only overridable values. Everything else a platform needs (tokens, chats,
// groups) is required in config.json; everything else the runtime needs is a
// constant in the module that owns it.
export const DEFAULTS = {
  relay: {
    timeZone: "",
    worker: { bin: "pi", idleMs: 3 * 3_600_000, syntheticSettleMs: 10 * 60_000 },
    turn: { roundMaxMs: 90 * 60_000 },
    queue: { maxWorkers: 5 },
    stall: { silenceMs: 10 * 60_000, toolMs: 10 * 60_000, checkMs: 60_000 },
    budget: { graceMs: 10 * 60_000 },
    /** Bot→bot handoffs allowed in one thread before a person speaks again. */
    maxRelayHops: 60,
    loop: { noticeMs: 45 * 60_000, renoticeMs: 2 * 3_600_000, noticeMax: 3, parkMs: 6 * 3_600_000 },
    // waitMs 0 = no deadline; the slot ends when the platform is idle, a newer
    // request replaces it, or someone cancels. A positive wait still expires.
    restart: { waitMs: 0, settleMs: 15_000, healthMs: 60_000, spawnMs: 15_000, unit: "agent-relay@%p" },
    // opencode talks to a private `opencode serve` over HTTP/SSE; `acp` is the rollback.
    opencode: { transport: "http" },
    // ACP session pool (grok). Worker idle/synthetic settle defaults live under relay.worker.
    pool: {
      enabled: false,
      maxSessions: 3,
      maxAgeMs: 4 * 3_600_000,
      firstFrameMs: 30 * 60_000,
    },
  },
};

// Keys removed because the behaviour behind them is now the only behaviour.
export const REMOVED_KEYS = {
  "relay.worker.mode": "RPC 是唯一模式",
  "relay.worker.steer": "steer 一律开启",
  "relay.turn.timeoutMs": "单轮没有墙钟熔断，边界是预算与 park",
  "relay.stall.actionMs": "卡住通知不会自动终止任务",
  "relay.budget.keyWindowMs": "会话不再有滚动窗口用量，预算只按单轮算",
  "relay.budget.keyWindowMaxMs": "会话不再有滚动窗口用量，预算只按单轮算",
  "relay.queue.depth": "消息一律排队，积压由内核熔断（BACKLOG_LIMIT），不再有可配的队列深度",
};

// "" means the machine's zone; anything else has to be one Intl accepts, so a typo
// fails at startup instead of throwing RangeError on the first formatted timestamp.
export function isTimeZone(value) {
  const name = String(value ?? "").trim();
  if (!name) return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function flatten(value, prefix = "", out = {}) {
  for (const [key, child] of Object.entries(value ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(child)) flatten(child, path, out);
    else out[path] = child;
  }
  return out;
}

function unflatten(flat) {
  const out = {};
  for (const [path, value] of Object.entries(flat)) {
    const parts = path.split(".");
    let cursor = out;
    for (const part of parts.slice(0, -1)) cursor = cursor[part] = cursor[part] ?? {};
    cursor[parts.at(-1)] = value;
  }
  return out;
}

export function resolveOptions(section = {}) {
  const problems = [];
  if (section !== undefined && !isPlainObject(section)) {
    return { options: DEFAULTS, problems: ["relay: expected an object"] };
  }
  const defaults = flatten(DEFAULTS.relay);
  const given = flatten(section ?? {});
  for (const [path, value] of Object.entries(given)) {
    if (REMOVED_KEYS[`relay.${path}`]) {
      problems.push(`relay.${path}: 已移除（${REMOVED_KEYS[`relay.${path}`]}），不能再配置`);
      continue;
    }
    if (!(path in defaults)) {
      problems.push(`relay.${path}: 未定义的键`);
      continue;
    }
    const expected = defaults[path];
    if (typeof expected === "number") {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        problems.push(`relay.${path}: expected a non-negative number, got ${JSON.stringify(value)}`);
      }
      continue;
    }
    if (typeof expected === "boolean") {
      if (typeof value !== "boolean") {
        problems.push(`relay.${path}: expected a boolean, got ${JSON.stringify(value)}`);
      }
      continue;
    }
    if (path === "timeZone") {
      if (!isTimeZone(value)) {
        problems.push(`relay.timeZone: expected "" or an IANA zone name, got ${JSON.stringify(value)}`);
      }
      continue;
    }
    if (path === "opencode.transport") {
      if (value !== "http" && value !== "acp") {
        problems.push(`relay.opencode.transport: expected "http" or "acp", got ${JSON.stringify(value)}`);
      }
      continue;
    }
    if (typeof value !== typeof expected || String(value).trim() === "") {
      problems.push(`relay.${path}: expected a non-empty string, got ${JSON.stringify(value)}`);
    }
  }
  if (problems.length) return { options: DEFAULTS, problems };
  return { options: { relay: unflatten({ ...defaults, ...given }) }, problems: [] };
}

export const GROUP_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;
export const BOT_ID_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;

/** Runtime view of `slack.bots`: flat appToken/botToken/botUser becomes a single `pi` bot. */
export function normalizeSlackSection(section, { defaultWorkerBin = "pi" } = {}) {
  const problems = [];
  const warnings = [];
  if (section === undefined || section === null) {
    return { section: null, bots: {}, problems: ["slack: missing"], warnings };
  }
  if (!isPlainObject(section)) {
    return { section: null, bots: {}, problems: ["slack: expected an object"], warnings };
  }

  let rawBots = section.bots;
  let migratedFromFlat = false;
  if (rawBots === undefined || rawBots === null) {
    if (section.appToken || section.botToken || section.botUser) {
      rawBots = {
        pi: {
          appToken: section.appToken,
          botToken: section.botToken,
          botUser: section.botUser,
          worker: { bin: defaultWorkerBin },
        },
      };
      migratedFromFlat = true;
      warnings.push("slack: flat appToken/botToken/botUser migrated to bots.pi");
    } else {
      problems.push("slack.bots: required (or legacy flat appToken/botToken/botUser)");
      return { section, bots: {}, problems, warnings, migratedFromFlat };
    }
  } else if (!isPlainObject(rawBots) || Array.isArray(rawBots)) {
    problems.push("slack.bots: expected an object keyed by bot id");
    return { section, bots: {}, problems, warnings, migratedFromFlat };
  }

  const bots = {};
  for (const [id, entry] of Object.entries(rawBots)) {
    if (!BOT_ID_PATTERN.test(id)) {
      problems.push(`slack.bots.${id}: invalid bot id`);
      continue;
    }
    if (!isPlainObject(entry)) {
      problems.push(`slack.bots.${id}: expected an object`);
      continue;
    }
    const appToken = entry.appToken;
    const botToken = entry.botToken;
    const botUser = entry.botUser;
    if (typeof appToken !== "string" || !appToken.trim()) problems.push(`slack.bots.${id}.appToken: required`);
    if (typeof botToken !== "string" || !botToken.trim()) problems.push(`slack.bots.${id}.botToken: required`);
    if (typeof botUser !== "string" || !botUser.trim()) problems.push(`slack.bots.${id}.botUser: required`);
    let workerBin = entry.worker?.bin ?? defaultWorkerBin;
    if (entry.worker !== undefined && !isPlainObject(entry.worker)) {
      problems.push(`slack.bots.${id}.worker: expected an object`);
      workerBin = defaultWorkerBin;
    } else if (typeof workerBin !== "string" || !workerBin.trim()) {
      problems.push(`slack.bots.${id}.worker.bin: expected a non-empty string`);
    }
    let emoji = entry.emoji;
    if (emoji !== undefined && typeof emoji !== "string") {
      problems.push(`slack.bots.${id}.emoji: expected a string`);
      emoji = undefined;
    }
    const cleanEmoji = typeof emoji === "string" ? emoji.trim().replace(/^:|:$/g, "") : "";
    bots[id] = {
      appToken: String(appToken ?? "").trim(),
      botToken: String(botToken ?? "").trim(),
      botUser: String(botUser ?? "").trim(),
      worker: { bin: String(workerBin ?? "").trim() || defaultWorkerBin },
      ...(cleanEmoji ? { emoji: cleanEmoji } : {}),
    };
  }
  if (!Object.keys(bots).length && !problems.length) problems.push("slack.bots: at least one bot required");

  const next = {
    ...section,
    bots,
  };
  return { section: next, bots, problems, warnings, migratedFromFlat };
}

export function listSlackBotIds(section) {
  return Object.keys(normalizeSlackSection(section).bots);
}

export function slackBot(section, botId) {
  return normalizeSlackSection(section).bots[botId] ?? null;
}

export function groupChannel(section, group) {
  const groups = section?.groups ?? {};
  const fallbackName = section?.defaultGroup ?? "system";
  const fallback = groups[fallbackName] ?? null;
  const name = String(group ?? "").trim();
  if (!name) return { chatId: fallback, group: fallbackName };
  if (!GROUP_PATTERN.test(name)) return { refused: "bad-group" };
  const hit = groups[name];
  if (hit) return { chatId: hit, group: name };
  return { chatId: fallback, group: fallbackName, unmapped: name };
}

export function readConfigFile(file) {
  if (!existsSync(file)) return { file, missing: true };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { file, problem: `bad-config: ${String(error?.message ?? error)}` };
  }
  if (!isPlainObject(raw)) return { file, problem: "bad-config: not-an-object" };
  return { file, config: raw };
}

export function readEnvFile(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) out[match[1]] = match[2].trim();
  }
  return out;
}

export function sessionsDirFor(cwd, home) {
  const slug = join(cwd).replace(/^\//, "").replace(/[/\\:]/g, "-");
  return join(home, ".pi/agent/sessions", `--${slug}--`);
}

export function createConfig({ env = process.env } = {}) {
  const home = env.HOME;
  const configDir = env.AGENT_RELAY_CONFIG_DIR ?? join(home, ".config/agent-relay");
  const cwd = env.AGENT_RELAY_WORKDIR ?? join(home, "code");
  const file = join(configDir, CONFIG_FILE);
  const loaded = readConfigFile(file);
  const resolved = resolveOptions(loaded.config?.relay);
  configureTimeZone(resolved.options.relay.timeZone);
  const problem = loaded.missing
    ? `missing-config: ${file}`
    : loaded.problem ?? (resolved.problems.length ? `bad-config: ${resolved.problems.join("; ")}` : null);
  return {
    home,
    cwd,
    configDir,
    configFile: file,
    config: loaded.config ?? null,
    configProblem: problem,
    options: resolved.options,
    workerBin: resolved.options.relay.worker.bin,
    logDir: join(configDir, "logs"),
    sessionsDir: env.AGENT_RELAY_SESSIONS_DIR ?? sessionsDirFor(cwd, home),
    promptsDir: join(SRC_DIR, "prompts"),
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    loopHistoryDir: join(configDir, "loops"),
    cli: "agent-relay",
    readEnv: (path) => readEnvFile(path),
    envFile: (name) => join(configDir, name),
    stateFile: (platform) => join(configDir, `relay-${platform}.json`),
    commandDir: (platform) => join(configDir, `relay-${platform}.cmd`),
    platform: (name) => (loaded.config?.[name] && typeof loaded.config[name] === "object" ? loaded.config[name] : null),
    log: defaultLog,
  };
}
