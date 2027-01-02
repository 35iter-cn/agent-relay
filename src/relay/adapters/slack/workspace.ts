import { DEFAULT_WORKER_BIN, MAX_WORKERS } from "../../../shared/limits.ts";
import { groupChannel, type BotConfig, type RelayConfig } from "../../../infra/config/types.ts";
import type { SlackApiFn, SlackFetch } from "./types.ts";
import { createSlackApi } from "./web-api.ts";
import { parseSessionKey } from "./model/thread-key.ts";

export class SlackWorkspace {
  readonly name = "slack";
  readonly surface = "this thread";
  readonly maxWorkers = MAX_WORKERS;
  readonly bots: Record<string, BotConfig>;
  readonly botIds: string[];
  readonly primaryId: string | null;
  readonly primary: BotConfig | undefined;
  readonly defaultChannel: string | null;
  readonly botUsers: Set<string>;
  readonly botIdByUser: Map<string, string>;
  readonly fetchFn: SlackFetch;
  private readonly apiForToken: (token: string) => SlackApiFn;
  private readonly apiFormForToken: (token: string) => SlackApiFn;
  private readonly apis = new Map<string, SlackApiFn>();
  private readonly formApis = new Map<string, SlackApiFn>();

  constructor(private readonly config: RelayConfig) {
    this.bots = config.bots ?? {};
    this.botIds = Object.keys(this.bots);
    this.primaryId = this.botIds[0] ?? null;
    this.primary = this.primaryId ? this.bots[this.primaryId] : undefined;
    this.defaultChannel = groupChannel(config, "").channel ?? null;
    this.botUsers = new Set(
      Object.values(this.bots)
        .map((bot) => bot.botUser)
        .filter((value): value is string => Boolean(value)),
    );
    this.botIdByUser = new Map(Object.entries(this.bots).map(([id, bot]) => [bot.botUser, id]));
    this.fetchFn = fetch;
    const api = createSlackApi(this.fetchFn);
    this.apiForToken = api.apiFor;
    this.apiFormForToken = api.apiFormFor;
  }

  get piBin(): string {
    return this.primary?.agent ?? DEFAULT_WORKER_BIN;
  }

  get relayConfig(): RelayConfig {
    return this.config;
  }

  botOf(botId: string | null | undefined): BotConfig | undefined {
    return (botId ? this.bots[botId] : undefined) ?? this.primary;
  }

  botIdOf(ctxOrKey: unknown): string | null {
    if (ctxOrKey && typeof ctxOrKey === "object") {
      const source = ctxOrKey as { botId?: unknown; key?: unknown; boundKey?: unknown };
      if (typeof source.botId === "string" && source.botId) return source.botId;
      const parsed = parseSessionKey(source.key ?? source.boundKey);
      if (parsed) return parsed.botId;
    } else if (typeof ctxOrKey === "string") {
      const parsed = parseSessionKey(ctxOrKey);
      if (parsed) return parsed.botId;
    }
    return this.primaryId;
  }

  apiForBot(botId: string | null | undefined): SlackApiFn | null {
    const token = this.botOf(botId)?.botToken;
    if (!token) return null;
    let api = this.apis.get(token);
    if (!api) {
      api = this.apiForToken(token);
      this.apis.set(token, api);
    }
    return api;
  }

  apiFormForBot(botId: string | null | undefined): SlackApiFn | null {
    const token = this.botOf(botId)?.botToken;
    if (!token) return null;
    let api = this.formApis.get(token);
    if (!api) {
      api = this.apiFormForToken(token);
      this.formApis.set(token, api);
    }
    return api;
  }

  identityFor(botId: string | null | undefined): string | null {
    const bot = this.botOf(botId);
    return bot?.botUser ? `${botId}:${bot.botUser}` : null;
  }

  workspaceFor(botId: string | null | undefined): string {
    const bot = this.botOf(botId ?? this.primaryId);
    if (!bot?.workspace) return "";
    return bot.teamId ? `${bot.workspace} (${bot.teamId})` : bot.workspace;
  }

  speakerIdForBot(botId: string): string {
    return this.bots[botId]?.botUser ?? botId;
  }

  normalizeSpeakerId(value: unknown): string {
    const id = String(value ?? "").trim();
    if (!id) return "";
    return this.bots[id] ? this.speakerIdForBot(id) : id;
  }

  splitLabel(label: unknown, fallbackId: unknown): { username: string; userId: string } {
    const text = String(label ?? "");
    const cut = text.lastIndexOf(":");
    if (cut > 0) return { username: text.slice(0, cut), userId: text.slice(cut + 1) };
    return { username: text || "unknown", userId: String(fallbackId ?? "") };
  }
}
