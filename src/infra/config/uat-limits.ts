import { UAT_LIMITS_ENV } from "../../application/shared/limits.ts";
import { ConfigError } from "../../application/contracts/config.ts";

export { UAT_LIMITS_ENV };

export interface UatLimits {
  workerIdleMs?: number;
  reloadIdleMs?: number;
  syntheticSettleMs?: number;
  syntheticToolMaxMs?: number;
  stallMs?: number;
  toolStallMs?: number;
  stallCheckMs?: number;
  firstFrameMs?: number;
  loopNoticeMs?: number;
  loopRenoticeMs?: number;
  loopParkMs?: number;
  loopThrottleMs?: number;
  threadRetentionMs?: number;
  tickMs?: number;
  restartWaitMs?: number;
  restartSettleMs?: number;
  deliveryRetryMs?: number;
}

export const UAT_LIMIT_KEYS: ReadonlyArray<keyof UatLimits> = [
  "workerIdleMs",
  "reloadIdleMs",
  "syntheticSettleMs",
  "syntheticToolMaxMs",
  "stallMs",
  "toolStallMs",
  "stallCheckMs",
  "firstFrameMs",
  "loopNoticeMs",
  "loopRenoticeMs",
  "loopParkMs",
  "loopThrottleMs",
  "threadRetentionMs",
  "tickMs",
  "restartWaitMs",
  "restartSettleMs",
  "deliveryRetryMs",
];

const KNOWN = new Set<string>(UAT_LIMIT_KEYS);

/** Parse `AGENT_RELAY_UAT_LIMITS=key=ms,key=ms`. Empty or unset means no overrides. */
export function parseUatLimits(raw: string | undefined | null): UatLimits {
  const text = String(raw ?? "").trim();
  if (!text) return {};
  const limits: UatLimits = {};
  for (const part of text.split(",")) {
    const item = part.trim();
    if (!item) throw new ConfigError(`bad ${UAT_LIMITS_ENV}: empty item`);
    const eq = item.indexOf("=");
    if (eq <= 0) throw new ConfigError(`bad ${UAT_LIMITS_ENV}: expected key=ms, got ${item}`);
    const key = item.slice(0, eq).trim();
    const value = item.slice(eq + 1).trim();
    if (!KNOWN.has(key)) throw new ConfigError(`bad ${UAT_LIMITS_ENV}: unknown key ${key}`);
    if (!/^[1-9]\d*$/.test(value))
      throw new ConfigError(
        `bad ${UAT_LIMITS_ENV}: ${key} must be a positive integer, got ${value}`,
      );
    const ms = Number(value);
    if (!Number.isSafeInteger(ms))
      throw new ConfigError(`bad ${UAT_LIMITS_ENV}: ${key} is out of range, got ${value}`);
    limits[key as keyof UatLimits] = ms;
  }
  return limits;
}

export function formatUatLimits(limits: UatLimits): string {
  return UAT_LIMIT_KEYS.filter((key) => limits[key] !== undefined)
    .map((key) => `${key}=${limits[key]}`)
    .join(",");
}

export function uatCoreDeps(limits: UatLimits) {
  const timings: Record<string, number> = {};
  if (limits.stallMs !== undefined) timings.stallMs = limits.stallMs;
  if (limits.toolStallMs !== undefined) timings.toolStallMs = limits.toolStallMs;
  if (limits.stallCheckMs !== undefined) timings.checkMs = limits.stallCheckMs;
  if (limits.firstFrameMs !== undefined) timings.firstFrameMs = limits.firstFrameMs;
  if (limits.syntheticToolMaxMs !== undefined)
    timings.syntheticToolMaxMs = limits.syntheticToolMaxMs;
  if (limits.loopNoticeMs !== undefined) timings.loopNoticeMs = limits.loopNoticeMs;
  if (limits.loopRenoticeMs !== undefined) timings.loopRenoticeMs = limits.loopRenoticeMs;
  if (limits.loopParkMs !== undefined) timings.loopParkMs = limits.loopParkMs;
  const restart: { waitMs?: number; settleMs?: number } = {};
  if (limits.restartWaitMs !== undefined) restart.waitMs = limits.restartWaitMs;
  if (limits.restartSettleMs !== undefined) restart.settleMs = limits.restartSettleMs;
  return {
    ...(limits.workerIdleMs !== undefined ? { workerIdleMs: limits.workerIdleMs } : {}),
    ...(limits.reloadIdleMs !== undefined ? { reloadIdleMs: limits.reloadIdleMs } : {}),
    ...(limits.syntheticSettleMs !== undefined
      ? { syntheticSettleMs: limits.syntheticSettleMs }
      : {}),
    ...(limits.threadRetentionMs !== undefined
      ? { threadRetentionMs: limits.threadRetentionMs }
      : {}),
    ...(limits.loopThrottleMs !== undefined ? { loopThrottleMs: limits.loopThrottleMs } : {}),
    ...(limits.deliveryRetryMs !== undefined ? { deliveryRetryMs: limits.deliveryRetryMs } : {}),
    ...(Object.keys(timings).length ? { timings } : {}),
    ...(Object.keys(restart).length ? { restart } : {}),
  };
}
