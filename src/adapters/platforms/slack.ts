#!/usr/bin/env bun
import { groupChannel } from "../../infra/config.ts";
import { pruneUploads } from "./shared/uploads.ts";
import { createBotDirectory, createMemberCache, isMembershipEvent, listConversationMembers, listWorkspaceUsers } from "./slack-membership.ts";
import { MAX_RELAY_HOPS, MAX_WORKERS, DEFAULT_WORKER_BIN } from "../../infra/shared/limits.ts";
import { classifyMentions, routeInbound, mentionsBot, mentionedUserIds } from "./slack-route.ts";
import { createIdentityResolver } from "../../infra/identity.ts";
import { replyText } from "../../domain/replies.ts";
import { ConfigError } from "../../ports/config.ts";
import { CHUNK_LIMIT, PROGRESS_EMOJI, FILES_ALERT, MEDIA_ALERT, createSlackApi, createRuntime, createMediaUploader, createReplyLocator, createAttachmentDownloader, composeText, shouldAlertFiles } from "./slack-api.ts";
import { createSocketClient, heartbeatVerdict, refreshDelayMs } from "./slack-socket.ts";
import { alertAllowed, createAlerter, createNoticeSender } from "./slack-notify.ts";
import { createThreadState, pruneThreads, sessionFor, resolveThread, parseSessionKey } from "./slack-threads.ts";

export { routeInbound, classifyMentions, mentionsBot, mentionedUserIds, repliesToBotMessage } from "./slack-route.ts";
export { createBotDirectory, createMemberCache, isMembershipEvent, listConversationMembers, listWorkspaceUsers } from "./slack-membership.ts";
export { CHUNK_LIMIT, PROGRESS_EMOJI, FILES_ALERT, MEDIA_ALERT, decideProgressMode, createRuntime, createMediaUploader, createReplyLocator, createAttachmentDownloader, composeText, shouldAlertFiles, sendMarkdown, normalizeForMatch, createSlackApi } from "./slack-api.ts";
export { createSocketClient, heartbeatVerdict, refreshDelayMs } from "./slack-socket.ts";
export { alertAllowed, createAlerter, createNoticeSender } from "./slack-notify.ts";
export { createThreadState, pruneThreads, sessionFor, resolveThread, parseSessionKey } from "./slack-threads.ts";

const PASSING_SUBTYPES = ["thread_broadcast", "file_share"];
const DUP_EVENT_TTL_MS = 10 * 60_000;

export function stripMentions(text: unknown): string {
  return String(text ?? "").replace(/\s*<@[A-Z0-9]+>/g, "").trim();
}

export function acceptsEvent(event: any, { botUser = null, botId = null, botUsers = null, botIds = null }: { botUser?: string | null; botId?: string | null; botUsers?: Set<string> | null; botIds?: Set<string> | null } = {}) {
  if (!event) return { ok: false, why: "empty" };
  if (event.subtype && !PASSING_SUBTYPES.includes(event.subtype)) return { ok: false, why: "subtype" };

  const ours = botUsers ? new Set(botUsers) : new Set(botUser ? [botUser] : []);
  const ids = botIds ? new Set(botIds) : new Set<string>();
  const authorIsBot = Boolean((event.user && ours.has(event.user)) || (event.bot_id && ids.has(event.bot_id)));
  if (authorIsBot) {
    // A configured bot may hand a thread to another configured bot: it has to
    // name that bot and carry a real body. Self-mentions and bare bot chatter
    // stay ignored, and the hop limit lives in the adapter (it needs state).
    const self = new Set([botUser, botId].filter(Boolean));
    if (![...mentionedUserIds(event.text)].some((id) => self.has(id))) return { ok: false, why: "bot" };
    if (!stripMentions(event.text) && !event.files?.length) return { ok: false, why: "empty-text" };
    return { ok: true, thread: event.thread_ts ?? event.ts, channel: event.channel, relayed: true };
  }
  if (event.bot_id) return { ok: false, why: "bot" };
  if (!stripMentions(event.text) && !event.files?.length) return { ok: false, why: "empty-text" };
  return { ok: true, thread: event.thread_ts ?? event.ts, channel: event.channel };
}


export function createPlatform({ config, log: baseLog, deps = {} }: { config: any; log: (...args: any[]) => void; deps?: Record<string, any> }) {
  const bots: Record<string, any> = config.bots ?? {};
  const botIds = Object.keys(bots);
  const primaryId = botIds[0] ?? null;
  const primary = primaryId ? bots[primaryId] : null;
  const defaultChannel = groupChannel(config, "").channel ?? null;
  const botUsers = new Set(Object.values(bots).map((b) => b.botUser).filter(Boolean));
  const botIdByUser = new Map(Object.entries(bots).map(([id, b]) => [b.botUser, id]));
  const log = baseLog;
  const fetchFn: (...args: any[]) => Promise<any> = deps.fetch ?? fetch;
  const identity = createIdentityResolver({ bots, configDir: config.configDir ?? null, fetchFn, log });
  const Socket = deps.WebSocket ?? WebSocket;
  const abortSignal = deps.abortSignal ?? null;
  const typing: { timer: ReturnType<typeof setTimeout> | null; cursor: number; busy: boolean; keys: Set<string> } = { timer: null, cursor: 0, busy: false, keys: new Set<string>() };
  const repos: any = deps.repos ?? null;
  const seenEvents = new Map<string, number>();

  function botOf(botId: string): any {
    return bots[botId] ?? primary;
  }

  function splitLabel(label: unknown, fallbackId: unknown): { username: string; userId: string } {
    const text = String(label ?? "");
    const cut = text.lastIndexOf(":");
    if (cut > 0) return { username: text.slice(0, cut), userId: text.slice(cut + 1) };
    return { username: text || "unknown", userId: String(fallbackId ?? "") };
  }

  function botIdOf(ctxOrKey: any): string | null {
    if (ctxOrKey && typeof ctxOrKey === "object") {
      if (ctxOrKey.botId) return ctxOrKey.botId;
      const parsed = parseSessionKey(ctxOrKey.key ?? ctxOrKey.boundKey);
      if (parsed) return parsed.botId;
    } else if (typeof ctxOrKey === "string") {
      const parsed = parseSessionKey(ctxOrKey);
      if (parsed) return parsed.botId;
    }
    return primaryId;
  }

  const { apiFor, apiFormFor } = createSlackApi(fetchFn);
  const botDirectory = deps.botDirectory ?? createBotDirectory({
    listUsers: async () => {
      const token = primary?.botToken ?? Object.values(bots)[0]?.botToken;
      if (!token) throw new Error("no bot token for users.list");
      return listWorkspaceUsers(apiFormFor(token));
    },
    log,
  });

  const membership = createMemberCache({
    bots,
    directory: botDirectory,
    listMembers: async (channel) => {
      const token = primary?.botToken ?? Object.values(bots)[0]?.botToken;
      if (!token) throw new Error("no bot token for conversations.members");
      return listConversationMembers(apiFormFor(token), channel);
    },
    log,
  });

  const { speakerIdForBot, normalizeSpeakerId, threadSpeakers, setThreadSpeakers, relayHopAllowed, resetRelayHops, crossHostNotices, clearCrossHostNotices } = createThreadState({ repos, bots, botIds, log });

  async function notifyCrossHostHandoff(ctx: any, text: string, sent: any): Promise<void> {
    const mentioned = [...mentionedUserIds(text)];
    if (!mentioned.length) return;
    await botDirectory.ensure();
    if (!botDirectory.known()) return;
    const foreign = mentioned.filter((id) => {
      if (botIds.some((botId) => bots[botId]?.botUser === id || bots[botId]?.botId === id)) return false;
      return botDirectory.isBot(id) || /^B[A-Z0-9]+$/.test(id);
    });
    if (!foreign.length) return;
    const thread = ctx?.replyTo ?? ctx?.thread ?? sent?.messageId ?? ctx?.messageId ?? null;
    const channel = ctx?.channel ?? defaultChannel;
    if (!channel) return;
    const notices = crossHostNotices();
    const key = String(thread ?? channel);
    if (notices[key]) return;
    notices[key] = Date.now();
    if (repos) repos.meta.setCrossHost(notices);
    log("warn", "cross-host-handoff", String(thread ?? ""), foreign.join(","));
    try {
      await runtimeFor(ctx).reply({ ...ctx, channel, replyTo: thread }, replyText("N5001", Date.now()));
    } catch (error) {
      log("warn", "cross-host-handoff-notice", String(error instanceof Error ? error.message : error));
    }
  }

  /** Tell the thread once that the bots stopped talking to each other. */
  async function postHopNotice(botId: string, channel: string, thread: string, ts: string): Promise<void> {
    const max = MAX_RELAY_HOPS;
    try {
      await runtimeFor({ botId }).reply(
        { channel, replyTo: thread, messageId: ts },
        `(auto-handoff has run ${max} times in a row; stopping here — one user message resumes it.)`,
      );
    } catch (error) {
      log("warn", "relay-hop-notice", String(error instanceof Error ? error.message : error));
    }
  }

  /**
   * Slack can deliver the same Socket Mode event twice (a retry, or two
   * overlapping connections during a refresh). Drop the second copy before
   * routing so the hop budget and the journal see one message once. The key is
   * per bot: an event delivered to two bots is two legitimate deliveries.
   */
  function firstDelivery(event: any, botId: string): boolean {
    const key = `${botId}:${event?.event_id ?? `${event?.channel ?? ""}:${event?.ts ?? ""}:${event?.subtype ?? "message"}`}`;
    const at = Date.now();
    const held = seenEvents.get(key);
    if (held !== undefined && at - held < DUP_EVENT_TTL_MS) return false;
    seenEvents.set(key, at);
    if (seenEvents.size > 1_000) {
      for (const [id, stamp] of seenEvents) if (at - stamp >= DUP_EVENT_TTL_MS) seenEvents.delete(id);
    }
    return true;
  }

  async function resolveSlackBotIds(): Promise<void> {
    for (const id of botIds) {
      const bot = bots[id];
      if (!bot?.botToken || (bot.botId && bot.workspace)) continue;
      try {
        const body = await apiFor(bot.botToken)("auth.test", {});
        if (body?.ok && body.bot_id) {
          bot.botId = String(body.bot_id);
          // The same call answers "which workspace am I in": the prompt names it so a
          // round never mistakes another workspace's channels for its own.
          bot.workspace = String(body.team ?? "");
          bot.teamId = String(body.team_id ?? "");
          bot.workspaceUrl = String(body.url ?? "");
          log("info", "bot-id", id, bot.botId);
        } else {
          log("warn", "bot-id", id, body?.error ?? "no-bot_id");
        }
      } catch (error) {
        log("warn", "bot-id", id, String(error instanceof Error ? error.message : error));
      }
    }
  }

  const alertOnce = createAlerter({ repos, log });

  const { openSocket, connect } = createSocketClient({ Socket, fetchFn, log, alertOnce });

  const runtimes = new Map<string, ReturnType<typeof createRuntime>>();
  const mediaUploaders = new Map<string, ReturnType<typeof createMediaUploader>>();
  for (const id of botIds) {
    const bot = bots[id];
    runtimes.set(id, createRuntime({
      api: bot.botToken ? apiFor(bot.botToken) : null,
      log,
      defaultChannel,
      emoji: bot.icon ?? PROGRESS_EMOJI,
    }));
    mediaUploaders.set(id, createMediaUploader({
      defaultChannel,
      token: bot.botToken ?? null,
      log,
      reply: (ctx, text) => runtimeFor(ctx).reply(ctx, text),
      alertOnce,
      fetchFn,
    }));
  }
  function runtimeFor(ctx: any): ReturnType<typeof createRuntime> {
    const id = botIdOf(ctx);
    return (runtimes.get(id as string) ?? runtimes.get(primaryId as string))!;
  }
  function postMedia(ctx: any, files: any[]): Promise<{ messageId: null; degraded: boolean }> {
    const id = botIdOf(ctx);
    const upload = (mediaUploaders.get(id as string) ?? mediaUploaders.get(primaryId as string))!;
    return upload(ctx, files);
  }

  function downloadAttachmentsFor(botId: string): ReturnType<typeof createAttachmentDownloader> {
    const bot = botOf(botId);
    return createAttachmentDownloader({
      config,
      log,
      defaultChannel,
      token: bot?.botToken ?? null,
      api: bot?.botToken ? apiFor(bot.botToken) : null,
      fetchFn,
    });
  }

  const adapter = {
    name: "slack",
    surface: "this thread",
    chunkLimit: CHUNK_LIMIT,
    maxWorkers: MAX_WORKERS,
    piBin: primary?.agent ?? DEFAULT_WORKER_BIN,
    bots,
    sessionFor,

    selfContext: (key: string) => ({
      channel: repos?.convs.get(key)?.channel ?? defaultChannel,
      thread: resolveThread(key),
      replyTo: resolveThread(key),
      boundKey: key,
      botId: botIdOf(key),
    }),
    resolveThread,
    workspaceFor: (botId: string) => {
      const bot = botOf(botId ?? primaryId);
      if (!bot?.workspace) return "";
      return bot.teamId ? `${bot.workspace} (${bot.teamId})` : bot.workspace;
    },

    identityFor: (botId: string) => {
      const bot = botOf(botId);
      return bot?.botUser ? `${botId}:${bot.botUser}` : null;
    },

    async start({ onMessage, onReady }: { onMessage: (msg: any) => Promise<void>; onReady?: () => void }) {
      if (config.configProblem) {
        log("error", config.configProblem.split(":")[0], config.configFile, config.configProblem);
        throw new ConfigError(config.configProblem);
      }
      if (!botIds.length || !primary?.appToken || !primary?.botToken || !defaultChannel) {
        const missing = !botIds.length ? "bots" : !primary?.appToken ? "bots[0].appToken" : !primary?.botToken ? "bots[0].botToken" : "groups[0].channel";
        log("error", "missing-config", config.configFile, missing);
        throw new ConfigError(`missing-config: ${config.configFile}: ${missing}`);
      }
      const handle = async (event: any, botId: string): Promise<void> => {
        if (isMembershipEvent(event)) {
          membership.apply(event);
          return;
        }
        if (!firstDelivery(event, botId)) return log("ignore", "duplicate-event", event?.ts ?? "", botId);
        const bot = botOf(botId);
        const allBotIds = new Set(Object.values(bots).map((item) => item?.botId).filter(Boolean));
        const verdict = acceptsEvent(event, { botUser: bot?.botUser, botId: bot?.botId, botUsers, botIds: allBotIds });
        if (!verdict.ok) return log("ignore", verdict.why, event?.ts ?? "", botId);
        if (!verdict.relayed) resetRelayHops(verdict.thread);
        const isIm = event.channel_type === "im";
        let roster: { local: Set<string>; other: Set<string>; status: "ok" | "unknown" };
        if (isIm) {
          roster = { local: new Set<string>([botId]), other: new Set<string>(), status: "ok" };
        } else {
          await botDirectory.ensure();
          roster = (await membership.rosterOrRefresh(verdict.channel))!;
        }
        const directoryKnown = isIm ? true : botDirectory.known();
        const mentions = isIm
          ? { mentioned: [...mentionedUserIds(event.text)], local: botIds.filter((id) => mentionsBot(event, bots[id])), foreign: [], other: [] }
          : classifyMentions(event, { bots, isBot: (id) => botDirectory.isBot(id), directoryKnown });
        if (!verdict.relayed) {
          clearCrossHostNotices(verdict.thread);
          const speakers = [];
          for (const id of mentions.local) {
            if (roster.local.has(id)) speakers.push(speakerIdForBot(id));
          }
          for (const id of mentions.foreign) {
            if (!directoryKnown || roster.other.has(id)) speakers.push(id);
          }
          if (speakers.length) setThreadSpeakers(verdict.thread, speakers);
        }
        const targets = routeInbound(event, {
          bots,
          members: roster.local,
          relayed: Boolean(verdict.relayed),
          otherBotsPresent: roster.other.size > 0,
          rosterKnown: roster.status === "ok" && directoryKnown,
          foreignMention: mentions.foreign.length > 0,
          threadOwner: (thread, id) => threadSpeakers(thread).has(speakerIdForBot(id)),
        });
        if (!targets.some((target) => target.botId === botId)) {
          return log("ignore", "route", event?.ts ?? "", botId);
        }
        const thread = verdict.thread;
        const mentioned = botIds.filter((id) => roster.local.has(id) && mentionsBot(event, bots[id]));
        if (verdict.relayed) {
          const hop = relayHopAllowed(thread, event.ts);
          if (!hop.allowed) {
            if (hop.firstBlock) await postHopNotice(botId, verdict.channel, thread, event.ts);
            return log("ignore", "relay-hop", event?.ts ?? "", botId);
          }
          if (mentioned.length) setThreadSpeakers(thread, mentioned.map(speakerIdForBot));
        }
        const key = sessionFor(thread, botId);
        const downloadAttachments = downloadAttachmentsFor(botId);
        const parsed = event.files?.length ? await downloadAttachments(event.files, verdict.channel) : { saved: [], failed: [], truncated: 0 };
        const text = composeText(event.text ?? "", parsed);
        if (shouldAlertFiles(parsed)) alertOnce("files", FILES_ALERT);
        const authorBotId = botIdByUser.get(event.user) ?? null;
        const authorType = authorBotId ? "bot" : "human";
        const authorUsername = authorBotId
          ? authorBotId
          : splitLabel(await identity.for(event.user, { botToken: bot?.botToken }), event.user).username;
        await onMessage({
          key,
          session: key,
          botId,
          dedupeId: `${botId}:${event.ts}`,
          messageId: event.ts,
          authorId: event.user,
          authorBotId,
          authorUsername,
          authorType,
          relayed: Boolean(verdict.relayed),
          mentioned,
          text,
          channel: verdict.channel,
          rootText: text,
          replyTo: thread,
          replyIds: [thread, event.thread_ts].filter(Boolean),
          attachments: parsed.saved,
        });
      };

      log("info", "start", `channel=${defaultChannel}`, `bots=${botIds.join(",")}`, `state=${config.stateDb?.() ?? "-"}`);
      await resolveSlackBotIds();
      try {
        pruneUploads(config.uploadsDir);
      } catch (error) {
        log("warn", "prune", String(error instanceof Error ? error.message : error));
      }
      let readyAnnounced = false;
      const announceReady = (): void => {
        if (readyAnnounced) return;
        readyAnnounced = true;
        onReady?.();
      };

      async function runBotSocket(botId: string): Promise<void> {
        const bot = bots[botId];
        let backoff = 1_000;
        let conn = null;
        let authAlerts = 0;
        for (;;) {
          if (abortSignal?.aborted) {
            conn?.shutdown("aborted");
            return;
          }
          if (!conn) {
            try {
              conn = await connect(await openSocket(bot.appToken), (event) => {
                handle(event, botId).catch((error) => log("error", "handle", botId, String(error)));
              });
              log("info", "socket-hello", botId);
              announceReady();
            } catch (error) {
              if (abortSignal?.aborted) return;
              log("error", "connect", botId, String(error));
              const authFailure = String(error).includes("invalid_auth") || String(error).includes("not_authed");
              authAlerts = authFailure ? authAlerts + 1 : 0;
              if (authFailure && authAlerts >= 3) alertOnce("auth", `relay: bot ${botId} cannot receive Slack events; app token authentication failed (${error})`);
              await new Promise((resolve) => setTimeout(resolve, backoff));
              backoff = Math.min(backoff * 2, 60_000);
              continue;
            }
            backoff = 1_000;
            authAlerts = 0;
          }

          const why = await Promise.race([
            conn.waitClosed,
            abortSignal
              ? new Promise<string>((resolve) => {
                  if (abortSignal.aborted) return resolve("aborted");
                  abortSignal.addEventListener("abort", () => resolve("aborted"), { once: true });
                })
              : new Promise<string>(() => {}),
          ]);
          if (why === "aborted" || abortSignal?.aborted) {
            conn?.shutdown("aborted");
            return;
          }
          log("warn", "connection-lost", botId, why);
          if (why.startsWith("stale:")) alertOnce("stale", `relay: bot ${botId}'s connection to Slack dropped (${why.slice(6)}); reconnecting automatically`);

          if (why === "refresh") {
            try {
              const next = await connect(await openSocket(bot.appToken), (event) => {
                handle(event, botId).catch((error) => log("error", "handle", botId, String(error)));
              });
              const old = conn;
              conn = next;
              old.shutdown("rotated");
              log("info", "rotated", botId, "refresh");
            } catch (error) {
              log("error", "rotate", botId, String(error));
              conn.shutdown("rotate-failed");
              conn = null;
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
            continue;
          }

          conn = null;
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }

      await Promise.all(botIds.map((id) => runBotSocket(id)));
    },

    async reply(ctx: any, text: string) {
      const sent = await runtimeFor(ctx).reply(ctx, text);
      await notifyCrossHostHandoff(ctx, text, sent);
      return sent;
    },

    postMedia,

    locateReply: createReplyLocator({ defaultChannel, tokenFor: (ctx) => botOf(ctx?.botId)?.botToken ?? null, log }),

    async edit(ctx: any, messageId: string | null, text: string) {
      return runtimeFor(ctx).edit(ctx, messageId, text);
    },

    async onProgress(ctx: any) {
      return runtimeFor(ctx).onProgress(ctx);
    },

    async addReceipt(ctx: any) {
      const id = botIdOf(ctx);
      const receipt = await runtimeFor(ctx).addReceipt(ctx);
      return receipt ? { ...receipt, botId: id } : receipt;
    },

    async removeReceipt(ctx: any) {
      return runtimeFor(ctx).removeReceipt(ctx);
    },

    async onProgressDone(ctx: any) {
      return runtimeFor(ctx).onProgressDone(ctx);
    },

    prune() {
      return pruneUploads(config.uploadsDir);
    },

    postNotice: createNoticeSender({ config, log, botOf, primaryId, defaultChannel, apiFor, setThreadSpeakers }),
  };

  return adapter;
}