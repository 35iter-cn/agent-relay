import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { log } from "../../application/shared/log.ts";
import type { BotConfig } from "../../application/contracts/config.ts";
import type { FetchLike } from "./thread-reader.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const MENTION = /<@([A-Z0-9]+)(?:\|[^>]*)?>/g;
const BARE = /(^|[^<\w])@([UW][A-Z0-9]{6,})/g;

/**
 * Slack hands agents raw ids: an author is `U0…`, a mention is `<@U0…>`, and a bot
 * cannot tell which of those is itself. Every label here is `name:id` so a reader can
 * match it against its own identity without a second lookup.
 */
export function label(name: unknown, id: unknown): string {
  const clean = String(name ?? "").trim();
  return clean ? `${clean}:${id}` : `unknown:${id}`;
}

interface IdentityCacheEntry {
  name: string;
  at: string;
}

interface UsersInfoResponse {
  ok?: boolean;
  user?: {
    profile?: { display_name?: string };
    real_name?: string;
    name?: string;
  };
}

export function createIdentityResolver({
  bots = {},
  configDir = null,
  fetchFn = fetch,
}: {
  bots?: Record<string, BotConfig>;
  configDir?: string | null;
  fetchFn?: FetchLike;
} = {}) {
  const byUser = new Map<string, string>();
  for (const [botId, bot] of Object.entries(bots)) {
    if (bot?.botUser) byUser.set(String(bot.botUser), String(bot.botId ?? botId));
  }
  const cacheFile = configDir ? `${configDir}/users.json` : null;
  let cache: Record<string, IdentityCacheEntry> | null = null;

  function readCache(): Record<string, IdentityCacheEntry> {
    if (cache) return cache;
    let loaded: Record<string, IdentityCacheEntry> = {};
    if (cacheFile) {
      try {
        loaded = JSON.parse(readFileSync(cacheFile, "utf8")) ?? {};
      } catch {
        loaded = {};
      }
    }
    cache = loaded;
    return loaded;
  }

  function writeCache() {
    if (!cacheFile) return;
    try {
      mkdirSync(dirname(cacheFile), { recursive: true, mode: 0o700 });
      writeFileSync(cacheFile, `${JSON.stringify(readCache(), null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      log("warn", "identity-cache", errorMessage(error));
    }
  }

  async function lookup(id: string, botToken: string | null): Promise<string | null> {
    const known = readCache()[id];
    if (known?.name) return known.name;
    if (!botToken) return null;
    try {
      const params = new URLSearchParams({ user: id });
      const res = await fetchFn("https://slack.com/api/users.info", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body: params.toString(),
      });
      const body = (await res.json().catch(() => null)) as UsersInfoResponse | null;
      if (!body?.ok) return null;
      const name =
        body.user?.profile?.display_name || body.user?.real_name || body.user?.name || null;
      if (name) {
        readCache()[id] = { name, at: new Date().toISOString() };
        writeCache();
      }
      return name;
    } catch (error) {
      log("warn", "identity-lookup", id, errorMessage(error));
      return null;
    }
  }

  return {
    /** `name:id` for a Slack user or bot id, resolved from config, cache, then users.info. */
    async for(
      id: unknown,
      { botToken = null }: { botToken?: string | null } = {},
    ): Promise<string> {
      const key = String(id ?? "").trim();
      if (!key) return "unknown:";
      const botId = byUser.get(key);
      if (botId) return label(botId, key);
      const name = await lookup(key, botToken);
      return label(name, key);
    },
    /** Rewrite `<@U…>` / `<@U…|label>` into `@name:id`; everything else in the body is untouched. */
    async clean(
      text: unknown,
      { botToken = null }: { botToken?: string | null } = {},
    ): Promise<string> {
      const body = String(text ?? "");
      if (!body.includes("@")) return body;
      const ids = new Set([...body.matchAll(MENTION)].map((match) => match[1]));
      for (const match of body.matchAll(BARE)) ids.add(match[2]);
      if (!ids.size) return body;
      const names = new Map<string, string>();
      for (const id of ids) names.set(id, await this.for(id, { botToken }));
      return body
        .replace(MENTION, (_all: string, id: string) => `@${names.get(id) ?? `unknown:${id}`}`)
        .replace(
          BARE,
          (_all: string, lead: string, id: string) => `${lead}@${names.get(id) ?? `unknown:${id}`}`,
        );
    },
  };
}
