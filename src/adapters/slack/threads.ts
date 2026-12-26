import { MAX_RELAY_HOPS, THREAD_RETENTION_MS } from "../../application/shared/limits.ts";
import { relayHopVerdict } from "./route.ts";
import type { BotConfig, Log } from "../../application/contracts/config.ts";
import type { Repositories } from "../persistence/repositories.ts";

const MESSAGE_TS = /^\d{10}\.\d+$/;
const SESSION_KEY = /^slack-(\d+)-([a-z][a-z0-9-]{0,15})$/;

export function sessionFor(thread: string, botId: string | null): string {
  const existing = parseSessionKey(thread);
  if (existing) {
    const next = botId == null ? null : String(botId).trim();
    if (next && next !== existing.botId) return `slack-${existing.tsDigits}-${next}`;
    return String(thread);
  }
  const id = String(botId ?? "pi").trim() || "pi";
  return `slack-${String(thread).replaceAll(".", "")}-${id}`;
}

export function resolveThread(key: unknown): string | null {
  const value = String(key ?? "").trim();
  if (MESSAGE_TS.test(value)) return value;
  const parsed = parseSessionKey(value);
  if (!parsed) return null;
  const digits = parsed.tsDigits;
  if (digits.length <= 10) return null;
  return `${digits.slice(0, 10)}.${digits.slice(10)}`;
}

export function parseSessionKey(key: unknown): { tsDigits: string; botId: string } | null {
  const match = String(key ?? "").match(SESSION_KEY);
  if (!match) return null;
  return { tsDigits: match[1], botId: match[2] };
}

export type ThreadCacheEntry = { lastMsgTs?: unknown } & Record<string, unknown>;

export function pruneThreads(
  threads: Record<string, ThreadCacheEntry> | undefined | null,
  now: number = Date.now(),
  retentionMs: number = THREAD_RETENTION_MS,
): Record<string, ThreadCacheEntry> {
  const kept: Record<string, ThreadCacheEntry> = {};
  for (const [key, value] of Object.entries(threads ?? {})) {
    const seen = Date.parse(String(value?.lastMsgTs ?? ""));
    if (Number.isFinite(seen) && now - seen > retentionMs) continue;
    kept[key] = value;
  }
  return kept;
}

export interface ThreadStateDeps {
  repos: Repositories | null;
  bots: Record<string, BotConfig>;
  botIds: string[];
  log: Log;
}

export function createThreadState({ repos, bots, botIds, log }: ThreadStateDeps) {
  void log;
  const speakerIdForBot = (botId: string): string => bots[botId]?.botUser ?? botId;
  const normalizeSpeakerId = (value: unknown): string => {
    const id = String(value ?? "").trim();
    if (!id) return "";
    return bots[id] ? speakerIdForBot(id) : id;
  };

  /** Exclusive speaker bot user ids for a Slack thread (`thread_ts` / root ts). */
  function threadSpeakers(thread: string): Set<string> {
    const listed = repos?.meta.threadSpeak(thread) ?? [];
    if (Array.isArray(listed) && listed.length) {
      return new Set(listed.map(normalizeSpeakerId).filter(Boolean));
    }
    const notice = repos?.notices.byMessageId(thread);
    if (notice?.botId)
      return bots[notice.botId] ? new Set([speakerIdForBot(notice.botId)]) : new Set();
    const owners = botIds.filter((id) => repos?.convs.get(sessionFor(thread, id)));
    return owners.length === 1 ? new Set([speakerIdForBot(owners[0])]) : new Set();
  }

  function setThreadSpeakers(thread: string, ids: string[]): void {
    if (!repos || !thread) return;
    const next = [...new Set(ids.map(normalizeSpeakerId).filter(Boolean))];
    if (!next.length) return;
    repos.meta.setThreadSpeak(thread, next);
  }

  /**
   * Bot-to-bot handoffs allowed in one thread before a person speaks again.
   * Both bot sockets see the same event in this process, so one `ts` counts once.
   */
  function relayHopAllowed(thread: string, ts: string): { allowed: boolean; firstBlock: boolean } {
    if (!repos || !thread || !ts) return { allowed: true, firstBlock: false };
    const held = repos.meta.hop(thread);
    const max = MAX_RELAY_HOPS;
    const verdict = relayHopVerdict(held, { ts, max });
    if (verdict.next !== held) repos.meta.setHop(thread, verdict.next ?? {});
    return { allowed: verdict.allowed, firstBlock: verdict.firstBlock };
  }

  function resetRelayHops(thread: string): void {
    if (!repos || !thread) return;
    if (!repos.meta.hop(thread)) return;
    repos.meta.deleteHop(thread);
  }

  const crossHostNoticeMemory: Record<string, number> = {};

  function crossHostNotices(): Record<string, number> {
    if (!repos) return crossHostNoticeMemory;
    return repos.meta.crossHost();
  }

  function clearCrossHostNotices(thread: string | null): void {
    if (!thread) return;
    if (!repos) {
      delete crossHostNoticeMemory[thread];
      return;
    }
    const notices = repos.meta.crossHost();
    if (!(thread in notices)) return;
    delete notices[thread];
    repos.meta.setCrossHost(notices);
  }

  return {
    speakerIdForBot,
    normalizeSpeakerId,
    threadSpeakers,
    setThreadSpeakers,
    relayHopAllowed,
    resetRelayHops,
    crossHostNotices,
    clearCrossHostNotices,
  };
}
