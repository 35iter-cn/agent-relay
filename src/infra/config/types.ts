/** The relay's own configuration surface: config.json keys plus the paths derived from them. */
import type { GroupConfig } from "../../shared/config.ts";

export {
  PLATFORM,
  type BotConfig,
  type GroupConfig,
  type RelayConfig,
  type SlackFormat,
} from "../../shared/config.ts";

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
