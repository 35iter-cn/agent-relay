#!/usr/bin/env bun
import { pruneUploads } from "./uploads.ts";
import {
  createBotDirectory,
  createMemberCache,
  isMembershipEvent,
  listConversationMembers,
  listWorkspaceUsers,
} from "./membership.ts";
import { MAX_WORKERS, DEFAULT_WORKER_BIN } from "../../application/shared/limits.ts";
import { classifyMentions, routeInbound, mentionsBot, mentionedUserIds } from "./route.ts";
import { createIdentityResolver } from "./identity.ts";
import {
  ConfigError,
  groupChannel,
  type BotConfig,
  type RelayConfig,
} from "../../application/contracts/config.ts";
import { log } from "../../application/shared/log.ts";
import type {
  InboundDelivery,
  PlatformAdapter,
  ReplyTarget,
} from "../../application/contracts/messaging.ts";
import type { MediaFile } from "../../domain/jobs/types.ts";
import type { Repositories } from "../persistence/repositories.ts";
import type { SocketCtor, SocketTimings } from "./socket.ts";
import type { SlackContext, SlackEvent, SlackFetch } from "./types.ts";
import {
  CHUNK_LIMIT,
  FILES_ALERT,
  createSlackApi,
  createRuntime,
  createMediaUploader,
  createReplyLocator,
  createAttachmentDownloader,
  composeText,
  shouldAlertFiles,
} from "./api.ts";
import { createSocketClient } from "./socket.ts";
import { createAlerter, createNoticeSender } from "./notify.ts";
import { createThreadState, sessionFor, resolveThread, parseSessionKey } from "./threads.ts";
import { acceptsEvent } from "./events.ts";
import { createPlatformHops } from "./platform-hops.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
export { acceptsEvent, stripMentions } from "./events.ts";

const DUP_EVENT_TTL_MS = 10 * 60_000;

export interface PlatformDeps {
  fetch?: SlackFetch;
  WebSocket?: SocketCtor;
  abortSignal?: AbortSignal | null;
  repos?: Repositories | null;
  botDirectory?: ReturnType<typeof createBotDirectory>;
  socketTimings?: SocketTimings;
}

export function createPlatform({
  config,
  deps = {},
}: {
  config: RelayConfig;
  deps?: PlatformDeps;
}): PlatformAdapter {
  const bots: Record<string, BotConfig> = config.bots ?? {};
  const botIds = Object.keys(bots);
  const primaryId = botIds[0] ?? null;
  const primary: BotConfig | undefined = primaryId ? bots[primaryId] : undefined;
  const defaultChannel = groupChannel(config, "").channel ?? null;
  const botUsers = new Set(
    Object.values(bots)
      .map((b) => b.botUser)
      .filter((value): value is string => Boolean(value)),
  );
  const botIdByUser = new Map(Object.entries(bots).map(([id, b]) => [b.botUser, id]));
  const fetchFn: SlackFetch = deps.fetch ?? fetch;
  const identity = createIdentityResolver({
    bots,
    configDir: config.configDir ?? null,
    fetchFn,
  });
  const Socket: SocketCtor = deps.WebSocket ?? (WebSocket as unknown as SocketCtor);
  const abortSignal = deps.abortSignal ?? null;
  const repos: Repositories | null = deps.repos ?? null;
  const seenEvents = new Map<string, number>();

  function botOf(botId: string | null | undefined): BotConfig | undefined {
    return (botId ? bots[botId] : undefined) ?? primary;
  }

  function splitLabel(label: unknown, fallbackId: unknown): { username: string; userId: string } {
    const text = String(label ?? "");
    const cut = text.lastIndexOf(":");
    if (cut > 0) return { username: text.slice(0, cut), userId: text.slice(cut + 1) };
    return { username: text || "unknown", userId: String(fallbackId ?? "") };
  }

  function botIdOf(ctxOrKey: unknown): string | null {
    if (ctxOrKey && typeof ctxOrKey === "object") {
      const source = ctxOrKey as { botId?: unknown; key?: unknown; boundKey?: unknown };
      if (typeof source.botId === "string" && source.botId) return source.botId;
      const parsed = parseSessionKey(source.key ?? source.boundKey);
      if (parsed) return parsed.botId;
    } else if (typeof ctxOrKey === "string") {
      const parsed = parseSessionKey(ctxOrKey);
      if (parsed) return parsed.botId;
    }
    return primaryId;
  }

  const { apiFor, apiFormFor } = createSlackApi(fetchFn);
  const botDirectory =
    deps.botDirectory ??
    createBotDirectory({
      listUsers: async () => {
        const token = primary?.botToken ?? Object.values(bots)[0]?.botToken;
        if (!token) throw new Error("no bot token for users.list");
        return listWorkspaceUsers(apiFormFor(token));
      },
    });

  const membership = createMemberCache({
    bots,
    directory: botDirectory,
    listMembers: async (channel) => {
      const token = primary?.botToken ?? Object.values(bots)[0]?.botToken;
      if (!token) throw new Error("no bot token for conversations.members");
      return listConversationMembers(apiFormFor(token), channel);
    },
  });

  const {
    speakerIdForBot,
    threadSpeakers,
    setThreadSpeakers,
    relayHopAllowed,
    resetRelayHops,
    crossHostNotices,
    clearCrossHostNotices,
  } = createThreadState({ repos, bots, botIds });

  const { notifyCrossHostHandoff, postHopNotice, firstDelivery, resolveSlackBotIds } =
    createPlatformHops({
      apiFor,
      botIds,
      bots,
      botDirectory,
      runtimeFor,
      crossHostNotices,
      repos,
      defaultChannel,
      seenEvents,
      DUP_EVENT_TTL_MS,
    });

  const alertOnce = createAlerter({ repos });

  const { openSocket, connect } = createSocketClient({
    Socket,
    fetchFn,
    alertOnce,
    timings: deps.socketTimings,
  });

  const runtimes = new Map<string, ReturnType<typeof createRuntime>>();
  const mediaUploaders = new Map<string, ReturnType<typeof createMediaUploader>>();
  for (const id of botIds) {
    const bot = bots[id];
    runtimes.set(
      id,
      createRuntime({
        api: bot.botToken ? apiFor(bot.botToken) : null,
        defaultChannel,
      }),
    );
    mediaUploaders.set(
      id,
      createMediaUploader({
        defaultChannel,
        token: bot.botToken ?? null,
        reply: (ctx, text) => runtimeFor(ctx).reply(ctx, text),
        alertOnce,
        fetchFn,
      }),
    );
  }
  function runtimeFor(ctx: SlackContext): ReturnType<typeof createRuntime> {
    const id = botIdOf(ctx);
    return (runtimes.get(id ?? "") ?? runtimes.get(primaryId ?? ""))!;
  }
  function postMedia(
    ctx: SlackContext,
    files: MediaFile[],
  ): Promise<{ messageId: null; degraded: boolean }> {
    const id = botIdOf(ctx);
    const upload = (mediaUploaders.get(id ?? "") ?? mediaUploaders.get(primaryId ?? ""))!;
    return upload(ctx, files);
  }

  function downloadAttachmentsFor(botId: string): ReturnType<typeof createAttachmentDownloader> {
    const bot = botOf(botId);
    return createAttachmentDownloader({
      config,
      defaultChannel,
      token: bot?.botToken ?? null,
      api: bot?.botToken ? apiFor(bot.botToken) : null,
      fetchFn,
    });
  }

  const adapter: PlatformAdapter = {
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

    async start({
      onMessage,
      onSessionStopped,
      onReady,
    }: {
      onMessage: (msg: InboundDelivery) => Promise<void>;
      onSessionStopped?: (stop: {
        channel: string;
        thread: string;
        botId: string;
        user?: string | null;
      }) => Promise<void> | void;
      onReady?: () => void;
    }): Promise<void> {
      if (config.configProblem) {
        log("error", config.configProblem.split(":")[0], config.configFile, config.configProblem);
        throw new ConfigError(config.configProblem);
      }
      if (!botIds.length || !primary?.appToken || !primary?.botToken || !defaultChannel) {
        const missing = !botIds.length
          ? "bots"
          : !primary?.appToken
            ? "bots[0].appToken"
            : !primary?.botToken
              ? "bots[0].botToken"
              : "groups[0].channel";
        log("error", "missing-config", config.configFile, missing);
        throw new ConfigError(`missing-config: ${config.configFile}: ${missing}`);
      }
      const handle = async (event: SlackEvent | undefined, botId: string): Promise<void> => {
        if (!event) return;
        if (event.type === "agent_session_stopped") {
          if (event.channel && event.thread_ts)
            await onSessionStopped?.({
              channel: event.channel,
              thread: event.thread_ts,
              botId,
              user: event.user ?? null,
            });
          return;
        }
        if (isMembershipEvent(event)) {
          membership.apply(event);
          return;
        }
        if (!firstDelivery(event, botId))
          return log("ignore", "duplicate-event", event?.ts ?? "", botId);
        const bot = botOf(botId);
        const allBotIds = new Set<string>(
          Object.values(bots)
            .map((item) => item?.botId)
            .filter((value): value is string => Boolean(value)),
        );
        const verdict = acceptsEvent(event, {
          botUser: bot?.botUser,
          botId: bot?.botId,
          botUsers,
          botIds: allBotIds,
        });
        if (!verdict.ok) return log("ignore", verdict.why ?? "", event.ts ?? "", botId);
        const thread = String(verdict.thread ?? "");
        const channel = String(verdict.channel ?? "");
        if (!verdict.relayed) resetRelayHops(thread);
        const isIm = event.channel_type === "im";
        let roster: { local: Set<string>; other: Set<string>; status: "ok" | "unknown" };
        if (isIm) {
          roster = { local: new Set<string>([botId]), other: new Set<string>(), status: "ok" };
        } else {
          await botDirectory.ensure();
          roster = (await membership.rosterOrRefresh(channel))!;
        }
        const directoryKnown = isIm ? true : botDirectory.known();
        const mentions = isIm
          ? {
              mentioned: [...mentionedUserIds(event.text)],
              local: botIds.filter((id) => mentionsBot(event, bots[id])),
              foreign: [],
              other: [],
            }
          : classifyMentions(event, {
              bots,
              isBot: (id) => botDirectory.isBot(id),
              directoryKnown,
            });
        if (!verdict.relayed) {
          clearCrossHostNotices(thread);
          const speakers: string[] = [];
          for (const id of mentions.local) {
            if (roster.local.has(id)) speakers.push(speakerIdForBot(id));
          }
          for (const id of mentions.foreign) {
            if (!directoryKnown || roster.other.has(id)) speakers.push(id);
          }
          if (speakers.length) setThreadSpeakers(thread, speakers);
        }
        const rootNotice = thread ? repos?.notices.byMessageId(thread) : null;
        if (
          rootNotice &&
          !rootNotice.botId &&
          !verdict.relayed &&
          mentions.local.length === 0 &&
          mentions.foreign.length === 0 &&
          threadSpeakers(thread).size === 0
        ) {
          return log("ignore", "notice-owner", event.ts ?? "", botId);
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
          return log("ignore", "route", event.ts ?? "", botId);
        }
        const mentioned = botIds.filter(
          (id) => roster.local.has(id) && mentionsBot(event, bots[id]),
        );
        if (verdict.relayed) {
          const hop = relayHopAllowed(thread, event.ts ?? "");
          if (!hop.allowed) {
            if (hop.firstBlock) await postHopNotice(botId, channel, thread, event.ts ?? "");
            return log("ignore", "relay-hop", event.ts ?? "", botId);
          }
          if (mentioned.length) setThreadSpeakers(thread, mentioned.map(speakerIdForBot));
        }
        const key = sessionFor(thread, botId);
        const downloadAttachments = downloadAttachmentsFor(botId);
        const parsed = event.files?.length
          ? await downloadAttachments(event.files, verdict.channel)
          : { saved: [], failed: [], truncated: 0 };
        const text = composeText(event.text ?? "", parsed);
        if (shouldAlertFiles(parsed)) alertOnce("files", FILES_ALERT);
        const authorBotId = botIdByUser.get(event.user ?? "") ?? null;
        const authorType = authorBotId ? "bot" : "human";
        const authorUsername = authorBotId
          ? authorBotId
          : splitLabel(await identity.for(event.user, { botToken: bot?.botToken }), event.user)
              .username;
        await onMessage({
          key,
          session: key,
          botId,
          dedupeId: `${botId}:${event.ts ?? ""}`,
          messageId: event.ts ?? null,
          authorId: event.user ?? null,
          authorBotId,
          authorUsername,
          authorType,
          relayed: Boolean(verdict.relayed),
          mentioned,
          text,
          channel: channel || null,
          rootText: text,
          replyTo: thread,
          replyIds: [thread, event.thread_ts].filter((id): id is string => Boolean(id)),
          attachments: parsed.saved,
        });
      };

      log(
        "info",
        "start",
        `channel=${defaultChannel}`,
        `bots=${botIds.join(",")}`,
        `state=${config.stateDb?.() ?? "-"}`,
      );
      await resolveSlackBotIds();
      try {
        pruneUploads(config.uploadsDir);
      } catch (error) {
        log("warn", "prune", errorMessage(error));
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
        let conn: Awaited<ReturnType<typeof connect>> | null = null;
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
              const authFailure =
                String(error).includes("invalid_auth") || String(error).includes("not_authed");
              authAlerts = authFailure ? authAlerts + 1 : 0;
              if (authFailure && authAlerts >= 3)
                alertOnce(
                  "auth",
                  `relay: bot ${botId} cannot receive Slack events; app token authentication failed (${error})`,
                );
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
          if (why.startsWith("stale:"))
            alertOnce(
              "stale",
              `relay: bot ${botId}'s connection to Slack dropped (${why.slice(6)}); reconnecting automatically`,
            );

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

    async reply(ctx: ReplyTarget, text: string) {
      const sent = await runtimeFor(ctx as SlackContext).reply(ctx as SlackContext, text);
      await notifyCrossHostHandoff(ctx as SlackContext, text, sent);
      return sent;
    },

    postMedia(ctx: ReplyTarget, files: MediaFile[] = []) {
      return postMedia(ctx as SlackContext, files);
    },

    locateReply: createReplyLocator({
      defaultChannel,
      tokenFor: (ctx) => botOf(ctx?.botId)?.botToken ?? null,
    }),

    async edit(ctx: ReplyTarget, messageId: string | null, text: string) {
      return runtimeFor(ctx as SlackContext).edit(ctx as SlackContext, messageId, text);
    },

    async onProgress(ctx: ReplyTarget) {
      return runtimeFor(ctx as SlackContext).onProgress(ctx as SlackContext);
    },

    async onProgressDone(ctx: ReplyTarget) {
      return runtimeFor(ctx as SlackContext).onProgressDone(ctx as SlackContext);
    },

    prune() {
      return pruneUploads(config.uploadsDir);
    },

    postNotice: createNoticeSender({
      config,
      botOf,
      primaryId,
      defaultChannel,
      apiFor,
      setThreadSpeakers,
    }),
  };

  return adapter;
}
