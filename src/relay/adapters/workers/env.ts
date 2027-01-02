import { UAT_LIMITS_ENV } from "../../../shared/limits.ts";

export const RELAY_CONFIG_DIR_ENV = "AGENT_RELAY_CONFIG_DIR";
export const RELAY_PLATFORM_ENV = "AGENT_RELAY_PLATFORM";

export const TURN_ENV_KEYS = [
  "AGENT_RELAY_KEY",
  "AGENT_RELAY_CONVERSATION_ID",
  "AGENT_RELAY_LOOP_ROUND_ID",
  "AGENT_RELAY_SELF_CHAIN",
  "AGENT_RELAY_BOT",
  "AGENT_RELAY_CHANNEL",
  "AGENT_RELAY_THREAD",
] as const;

const TURN_ENV_SET = new Set<string>(TURN_ENV_KEYS);

export function isRelayTurnEnv(name: string): boolean {
  return TURN_ENV_SET.has(name);
}

export function stripRelayTurnEnv(env: Record<string, string | undefined>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (name === UAT_LIMITS_ENV) continue;
    if (name === RELAY_PLATFORM_ENV) continue;
    if (isRelayTurnEnv(name)) continue;
    kept[name] = value;
  }
  return kept;
}
