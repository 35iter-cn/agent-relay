import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { log as defaultLog } from "./shared/log.mjs";
import { DEFAULT_WORKER_BIN } from "./shared/limits.mjs";
import { configureTimeZone } from "./shared/time.mjs";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

export const CONFIG_FILE = "config.json";
export const MIGRATE_CONFIG_COMMAND = "bun scripts/migrate-config.mjs";

/** The one adapter this relay serves. It is the boundary name on disk and on the command line. */
export const PLATFORM = "slack";

// Deployment identity only. How the relay behaves is a constant in
// src/shared/limits.mjs; the per-platform sections carry credentials, channels
// and bot identity.
export const DEFAULTS = {
  relay: {
    timeZone: "",
    restart: { unit: "agent-relay@%p" },
  },
};

// Keys the config file no longer has. Each one is refused at startup with its
// reason so an old file fails loudly, and `scripts/migrate-config.mjs` drops it.
// The behaviour behind every entry is now the only behaviour.
export const RETIRED_KEYS = {
  "worker.bin": "worker 可执行文件按 bot 配置（bots.<id>.worker.bin），默认固定为 pi",
  "worker.idleMs": "空闲 worker 的关闭是固定策略（3h）",
  "worker.syntheticSettleMs": "无终端的合成结算等待是固定策略（10m）",
  "worker.mode": "RPC 是唯一模式",
  "worker.steer": "steer 一律开启",
  "turn.roundMaxMs": "对话轮次的墙钟预算固定为 90m",
  "turn.timeoutMs": "单轮没有墙钟熔断，边界是预算与 park",
  "queue.maxWorkers": "并行 worker 数固定为 5",
  "queue.depth": "消息一律排队，积压由内核熔断（BACKLOG_LIMIT），不再有可配的队列深度",
  "stall.silenceMs": "停滞阈值是固定策略（静默 10m）",
  "stall.toolMs": "停滞阈值是固定策略（工具 10m）",
  "stall.checkMs": "看门狗节拍固定为 1m",
  "stall.actionMs": "卡住通知不会自动终止任务",
  "budget.graceMs": "工具中途的预算宽限固定为 10m",
  "budget.keyWindowMs": "会话不再有滚动窗口用量，预算只按单轮算",
  "budget.keyWindowMaxMs": "会话不再有滚动窗口用量，预算只按单轮算",
  maxRelayHops: "bot 间转交上限固定为 60",
  "loop.noticeMs": "loop 运行通知固定为 45m",
  "loop.renoticeMs": "loop 提醒间隔固定为 2h",
  "loop.noticeMax": "loop 提醒次数固定为 3",
  "loop.parkMs": "loop 停机上限固定为 6h",
  "restart.waitMs": "重启默认无期限（0）",
  "restart.settleMs": "重启的静默窗口固定为 15s",
  "restart.healthMs": "重启的健康检查固定为 60s",
  "restart.spawnMs": "重启单元的注册超时固定为 15s",
  "pool.enabled": "ACP 池是 grok 的唯一行为（常开）",
  "pool.maxSessions": "池会话上限固定为 3",
  "pool.maxAgeMs": "池回收年龄固定为 4h",
  "pool.firstFrameMs": "首帧停滞预算固定为 30m",
  "opencode.transport": "opencode acp 回退已移除，只剩 HTTP/SSE",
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

export function resolveOptions(section = {}) {
  if (section !== undefined && !isPlainObject(section)) {
    return { options: DEFAULTS, problems: ["relay: expected an object"] };
  }
  const problems = [];
  const options = { relay: { timeZone: DEFAULTS.relay.timeZone, restart: { ...DEFAULTS.relay.restart } } };
  for (const [path, value] of Object.entries(flatten(section ?? {}))) {
    if (Object.hasOwn(RETIRED_KEYS, path)) {
      problems.push(`relay.${path}: 已移除（${RETIRED_KEYS[path]}）；运行 ${MIGRATE_CONFIG_COMMAND} 清理 config.json`);
      continue;
    }
    if (path === "timeZone") {
      if (!isTimeZone(value)) {
        problems.push(`relay.timeZone: expected "" or an IANA zone name, got ${JSON.stringify(value)}`);
      } else {
        options.relay.timeZone = value;
      }
      continue;
    }
    if (path === "restart.unit") {
      if (typeof value !== "string" || !value.trim()) {
        problems.push(`relay.restart.unit: expected a non-empty string, got ${JSON.stringify(value)}`);
      } else {
        options.relay.restart.unit = value;
      }
      continue;
    }
    problems.push(`relay.${path}: 未定义的键`);
  }
  if (problems.length) return { options: DEFAULTS, problems };
  return { options, problems: [] };
}

export const GROUP_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;
export const BOT_ID_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;

/** Runtime view of `slack.bots`: flat appToken/botToken/botUser becomes a single `pi` bot. */
export function normalizeSlackSection(section, { defaultWorkerBin = DEFAULT_WORKER_BIN } = {}) {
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

export function slackBot(section, botId) {
  return normalizeSlackSection(section).bots[botId] ?? null;
}

export function groupChannel(section, group) {
  const groups = section?.groups ?? {};
  const fallbackName = section?.defaultGroup ?? "system";
  const fallback = groups[fallbackName] ?? null;
  const name = String(group ?? "").trim();
  if (!name) return { channel: fallback, group: fallbackName };
  if (!GROUP_PATTERN.test(name)) return { refused: "bad-group" };
  const hit = groups[name];
  if (hit) return { channel: hit, group: name };
  return { channel: fallback, group: fallbackName, unmapped: name };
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
    logDir: join(configDir, "logs"),
    sessionsDir: env.AGENT_RELAY_SESSIONS_DIR ?? sessionsDirFor(cwd, home),
    promptsDir: join(SRC_DIR, "prompts"),
    userPromptsDir: join(configDir, "prompts"),
    uploadsDir: join(configDir, "uploads"),
    loopHistoryDir: join(configDir, "loops"),
    cli: "agent-relay",
    stateFile: () => join(configDir, `relay-${PLATFORM}.json`),
    commandDir: () => join(configDir, `relay-${PLATFORM}.cmd`),
    slack: isPlainObject(loaded.config?.slack) ? loaded.config.slack : null,
    log: defaultLog,
  };
}
