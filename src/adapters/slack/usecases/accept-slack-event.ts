import { log } from "../../../shared/log.ts";
import { MAX_RELAY_HOPS } from "../../../shared/limits.ts";
import type { InboundDelivery, SessionStop } from "../../../shared/messaging.ts";
import type { ConversationService } from "../../../application/usecases/conversations/service.ts";
import type { NoticeService } from "../../../application/usecases/notices/service.ts";
import { composeText, shouldAlertFiles } from "../model/attachments.ts";
import { acceptsEvent } from "../model/events.ts";
import { classifyMentions, mentionedUserIds, mentionsBot, routeInbound } from "../model/route.ts";
import { sessionFor } from "../model/thread-key.ts";
import type { SlackEvent } from "../types.ts";
import type { createBotDirectory, createMemberCache } from "../membership.ts";
import { isMembershipEvent } from "../membership.ts";
import type { createIdentityResolver } from "../identity.ts";
import type { SlackStateStore } from "../../persistence/sqlite/slack-state-store.ts";
import type { SlackWorkspace } from "../workspace.ts";
import type { DeliverSlackReply } from "./deliver-slack-reply.ts";
import type { DownloadSlackAttachments } from "./download-slack-attachments.ts";

const DUP_EVENT_TTL_MS = 10 * 60_000;

export interface SlackEventHandlers {
  onMessage: (msg: InboundDelivery) => Promise<void>;
  onSessionStopped?: (stop: SessionStop) => Promise<void> | void;
  onReady?: () => void;
}

export class AcceptSlackEvent {
  private readonly seenEvents = new Map<string, number>();

  constructor(
    private readonly slackWorkspace: SlackWorkspace,
    private readonly slackStateStore: SlackStateStore,
    private readonly slackBotDirectory: ReturnType<typeof createBotDirectory>,
    private readonly slackMembership: ReturnType<typeof createMemberCache>,
    private readonly slackIdentity: ReturnType<typeof createIdentityResolver>,
    private readonly downloadSlackAttachments: DownloadSlackAttachments,
    private readonly notices: NoticeService,
    private readonly conversations: ConversationService,
    private readonly deliverSlackReply: DeliverSlackReply,
  ) {}

  private firstDelivery(event: SlackEvent | null | undefined, botId: string): boolean {
    const key = `${botId}:${event?.event_id ?? `${event?.channel ?? ""}:${event?.ts ?? ""}:${event?.subtype ?? "message"}`}`;
    const at = Date.now();
    const held = this.seenEvents.get(key);
    if (held !== undefined && at - held < DUP_EVENT_TTL_MS) return false;
    this.seenEvents.set(key, at);
    if (this.seenEvents.size > 1_000) {
      for (const [id, stamp] of this.seenEvents)
        if (at - stamp >= DUP_EVENT_TTL_MS) this.seenEvents.delete(id);
    }
    return true;
  }

  private threadSpeakers(thread: string): Set<string> {
    const listed = this.slackStateStore.threadSpeakers(thread);
    if (listed.length) {
      return new Set(
        listed.map((id) => this.slackWorkspace.normalizeSpeakerId(id)).filter(Boolean),
      );
    }
    const notice = this.notices.byMessageId(thread);
    if (notice?.botId)
      return this.slackWorkspace.bots[notice.botId]
        ? new Set([this.slackWorkspace.speakerIdForBot(notice.botId)])
        : new Set();
    const owners = this.slackWorkspace.botIds.filter((id) =>
      this.conversations.byThread(thread, id),
    );
    return owners.length === 1
      ? new Set([this.slackWorkspace.speakerIdForBot(owners[0])])
      : new Set();
  }

  private setThreadSpeakers(thread: string, ids: string[]): void {
    const next = [
      ...new Set(ids.map((id) => this.slackWorkspace.normalizeSpeakerId(id)).filter(Boolean)),
    ];
    if (next.length) this.slackStateStore.setThreadSpeakers(thread, next);
  }

  private async postHopNotice(
    botId: string,
    channel: string,
    thread: string,
    ts: string,
  ): Promise<void> {
    try {
      await this.deliverSlackReply.sendText(
        { botId, channel, thread, replyTo: thread, messageId: ts },
        `(auto-handoff has run ${MAX_RELAY_HOPS} times in a row; stopping here — one user message resumes it.)`,
      );
    } catch (error) {
      log("warn", "relay-hop-notice", String(error));
    }
  }

  async execute(
    event: SlackEvent | undefined,
    botId: string,
    handlers: SlackEventHandlers,
  ): Promise<void> {
    if (!event) return;
    if (event.type === "agent_session_stopped") {
      if (event.channel && event.thread_ts)
        await handlers.onSessionStopped?.({
          channel: event.channel,
          thread: event.thread_ts,
          botId,
          user: event.user ?? null,
        });
      return;
    }
    if (isMembershipEvent(event)) {
      this.slackMembership.apply(event);
      return;
    }
    if (!this.firstDelivery(event, botId))
      return log("ignore", "duplicate-event", event?.ts ?? "", botId);
    const ws = this.slackWorkspace;
    const bots = ws.bots;
    const botIds = ws.botIds;
    const bot = ws.botOf(botId);
    const allBotIds = new Set<string>(
      Object.values(bots)
        .map((item) => item?.botId)
        .filter((value): value is string => Boolean(value)),
    );
    const verdict = acceptsEvent(event, {
      botUser: bot?.botUser,
      botId: bot?.botId,
      botUsers: ws.botUsers,
      botIds: allBotIds,
    });
    if (!verdict.ok) return log("ignore", verdict.why ?? "", event.ts ?? "", botId);
    const thread = String(verdict.thread ?? "");
    const channel = String(verdict.channel ?? "");
    if (!verdict.relayed) this.slackStateStore.resetRelayHops(thread);
    const isIm = event.channel_type === "im";
    let roster: { local: Set<string>; other: Set<string>; status: "ok" | "unknown" };
    if (isIm) {
      roster = { local: new Set<string>([botId]), other: new Set<string>(), status: "ok" };
    } else {
      await this.slackBotDirectory.ensure();
      roster = (await this.slackMembership.rosterOrRefresh(channel))!;
    }
    const directoryKnown = isIm ? true : this.slackBotDirectory.known();
    const mentions = isIm
      ? {
          mentioned: [...mentionedUserIds(event.text)],
          local: botIds.filter((id) => mentionsBot(event, bots[id])),
          foreign: [],
          other: [],
        }
      : classifyMentions(event, {
          bots,
          isBot: (id) => this.slackBotDirectory.isBot(id),
          directoryKnown,
        });
    if (!verdict.relayed) {
      this.slackStateStore.clearCrossHostNotices(thread);
      const speakers: string[] = [];
      for (const id of mentions.local) {
        if (roster.local.has(id)) speakers.push(ws.speakerIdForBot(id));
      }
      for (const id of mentions.foreign) {
        if (!directoryKnown || roster.other.has(id)) speakers.push(id);
      }
      if (speakers.length) this.setThreadSpeakers(thread, speakers);
    }
    const rootNotice = thread ? this.notices.byMessageId(thread) : null;
    if (
      rootNotice &&
      !rootNotice.botId &&
      !verdict.relayed &&
      mentions.local.length === 0 &&
      mentions.foreign.length === 0 &&
      this.threadSpeakers(thread).size === 0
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
      noticeOwner: rootNotice?.botId ?? null,
      threadOwner: (ownerThread, id) =>
        this.threadSpeakers(ownerThread).has(ws.speakerIdForBot(id)),
    });
    if (!targets.some((target) => target.botId === botId)) {
      return log("ignore", "route", event.ts ?? "", botId);
    }
    const mentioned = botIds.filter((id) => roster.local.has(id) && mentionsBot(event, bots[id]));
    if (verdict.relayed) {
      const hop = this.slackStateStore.relayHopAllowed(thread, event.ts ?? "");
      if (!hop.allowed) {
        if (hop.firstBlock) await this.postHopNotice(botId, channel, thread, event.ts ?? "");
        return log("ignore", "relay-hop", event.ts ?? "", botId);
      }
      if (mentioned.length)
        this.setThreadSpeakers(
          thread,
          mentioned.map((id) => ws.speakerIdForBot(id)),
        );
    }
    const key = sessionFor(thread, botId);
    const parsed = event.files?.length
      ? await this.downloadSlackAttachments.execute(event.files, verdict.channel ?? null, botId)
      : { saved: [], failed: [], truncated: 0 };
    const text = composeText(event.text ?? "", parsed);
    if (shouldAlertFiles(parsed)) this.slackStateStore.alertOnce("files", FILES_ALERT);
    const authorBotId = ws.botIdByUser.get(event.user ?? "") ?? null;
    const authorType = authorBotId ? "bot" : "human";
    const authorUsername = authorBotId
      ? authorBotId
      : ws.splitLabel(
          await this.slackIdentity.for(event.user, { botToken: bot?.botToken }),
          event.user,
        ).username;
    await handlers.onMessage({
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
      thread,
      replyTo: thread,
      replyIds: [thread, event.thread_ts].filter((id): id is string => Boolean(id)),
      attachments: parsed.saved,
    });
  }
}

export const FILES_ALERT =
  "relay: Slack attachment download failed — check that the app has files:read and has been reinstalled";
