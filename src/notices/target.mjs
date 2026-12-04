import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A Slack channel id (`C…`, `G…`, `D…`); group names are lowercase, so the two never collide. */
const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;

export function looksLikeChannelId(value) {
  return CHANNEL_ID.test(String(value ?? "").trim());
}

/** The configured group table; a config without a slack section has none. */
export function noticeGroups(config) {
  const slack = typeof config?.platform === "function" ? config.platform("slack") : config?.slack;
  const groups = slack?.groups;
  return groups && typeof groups === "object" ? groups : {};
}

/**
 * The channel a thread lives in, from what the relay already knows: the conversation
 * that owns it (`slack-<tsDigits>-<bot>`), then the thread cache
 * (`<configDir>/threads/<channel>__<ts>.json`). Slack has no ts→channel API, so an
 * unknown thread has no answer — the caller must say so instead of guessing a channel.
 */
export function chatIdForThread({ state = null, configDir = "" } = {}, threadTs) {
  const ts = String(threadTs ?? "").trim();
  if (!ts) return null;
  const digits = ts.replace(".", "");
  for (const [key, entry] of Object.entries(state?.convs ?? {})) {
    if (key.startsWith(`slack-${digits}-`) && entry?.chatId) return String(entry.chatId);
  }
  const dir = join(configDir, "threads");
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(`__${ts}.json`));
  } catch {
    return null;
  }
  for (const name of names) {
    let channel = null;
    try {
      channel = JSON.parse(readFileSync(join(dir, name), "utf8"))?.channel ?? null;
    } catch {}
    if (!channel) channel = name.slice(0, name.indexOf("__"));
    if (channel) return String(channel);
  }
  return null;
}

/**
 * Resolve what `notice emit` targets.
 * - `--channel` names a configured group → the group (the adapter maps it to its channel);
 * - `--channel` is a channel id → that chatId;
 * - only `--thread` → the channel that owns the thread, or a refusal;
 * - nothing → the default group.
 */
export function resolveNoticeTarget(config, { channel = "", threadTs = "", state = null } = {}) {
  const name = String(channel ?? "").trim();
  const thread = String(threadTs ?? "").trim();
  if (name) {
    if (noticeGroups(config)[name]) return { group: name };
    if (looksLikeChannelId(name)) return { chatId: name };
    return { refused: "bad-channel" };
  }
  if (thread) {
    const chatId = chatIdForThread({ state, configDir: config?.configDir ?? "" }, thread);
    return chatId ? { chatId } : { refused: "thread-unresolved" };
  }
  return {};
}
