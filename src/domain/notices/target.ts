import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A Slack channel id (`C…`, `G…`, `D…`); group names are lowercase, so the two never collide. */
const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;

export function looksLikeChannelId(value: unknown): boolean {
  return CHANNEL_ID.test(String(value ?? "").trim());
}

/** The configured groups as a name → channel table. */
export function noticeGroups(config: any): Record<string, string> {
  const groups = Array.isArray(config?.groups) ? config.groups : [];
  return Object.fromEntries(groups.map((group: any) => [group.name, group.channel]));
}

/**
 * The channel a thread lives in, from what the relay already knows: the conversation
 * that owns it (`slack-<tsDigits>-<bot>`), then the thread cache
 * (`<configDir>/threads/<channel>__<ts>.json`). Slack has no ts→channel API, so an
 * unknown thread has no answer — the caller must say so instead of guessing a channel.
 */
export function channelForThread({ state = null, configDir = "" }: { state?: any; configDir?: string } = {}, thread: unknown): string | null {
  const ts = String(thread ?? "").trim();
  if (!ts) return null;
  const digits = ts.replace(".", "");
  for (const [key, entry] of Object.entries(state?.convs ?? {}) as [string, any][]) {
    if (key.startsWith(`slack-${digits}-`) && entry?.channel) return String(entry.channel);
  }
  const dir = join(configDir, "threads");
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(`__${ts}.json`));
  } catch {
    return null;
  }
  for (const name of names) {
    let channel: any = null;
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
 * - `--channel` is a channel id → that channel;
 * - only `--thread` → the channel that owns the thread, or a refusal;
 * - nothing → the default group.
 */
export function resolveNoticeTarget(config: any, { channel = "", thread = "", state = null }: { channel?: unknown; thread?: unknown; state?: any } = {}) {
  const name = String(channel ?? "").trim();
  const ts = String(thread ?? "").trim();
  if (name) {
    if (noticeGroups(config)[name]) return { group: name };
    if (looksLikeChannelId(name)) return { channel: name };
    return { refused: "bad-channel" };
  }
  if (ts) {
    const found = channelForThread({ state, configDir: config?.configDir ?? "" }, ts);
    return found ? { channel: found } : { refused: "thread-unresolved" };
  }
  return {};
}
