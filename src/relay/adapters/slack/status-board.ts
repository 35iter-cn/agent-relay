import { AGENT_STATUS_REFRESH_MS } from "../../../shared/limits.ts";
import { log } from "../../../shared/log.ts";
import { errorMessage } from "../../../shared/errors.ts";
import type { ProgressMark } from "../../../shared/messaging.ts";
import type { SlackApiResult, SlackContext, SlackProgress } from "./types.ts";
import type { SlackWorkspace } from "./workspace.ts";

const AGENT_STATUS_ERRORS = new Set([
  "missing_scope",
  "not_allowed_token_type",
  "not_authorized",
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
]);

type StatusEntry = {
  key: string;
  channel: string;
  thread: string;
  turns: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
};

export class SlackStatusBoard {
  private readonly statuses = new Map<string, StatusEntry>();
  private readonly statusChains = new Map<string, Promise<SlackApiResult>>();
  private statusFailureLogged = false;

  constructor(private readonly slackWorkspace: SlackWorkspace) {}

  private statusTarget(
    ctx: SlackContext,
  ): { channel: string; thread: string; key: string; botId: string | null } | null {
    const channel = ctx?.channel ?? this.slackWorkspace.defaultChannel;
    const thread = ctx?.thread ?? ctx?.replyTo ?? ctx?.messageId;
    if (!channel || !thread) return null;
    const botId = this.slackWorkspace.botIdOf(ctx);
    return {
      channel: String(channel),
      thread: String(thread),
      key: `${botId ?? ""}:${channel}:${thread}`,
      botId,
    };
  }

  private logStatusFailure(error: string): void {
    if (this.statusFailureLogged) return;
    this.statusFailureLogged = true;
    if (AGENT_STATUS_ERRORS.has(error)) {
      log(
        "warn",
        "agent-status-denied",
        error,
        "enable Agent View in the Slack app manifest, reinstall the app with assistant:write, and restart the relay",
      );
    } else {
      log("warn", "agent-status-unavailable", error);
    }
  }

  private async setStatus(
    target: { channel: string; thread: string; botId: string | null },
    status: "processing" | "active",
  ): Promise<SlackApiResult> {
    const api = this.slackWorkspace.apiForBot(target.botId);
    if (!api) return { ok: false, error: "no-token" };
    const res = await api("agents.sessions.setStatus", {
      channel_id: target.channel,
      thread_ts: target.thread,
      status,
    });
    if (!res.ok) this.logStatusFailure(res.error ?? "unknown");
    return res;
  }

  private queueStatus(
    target: { key: string; channel: string; thread: string; botId: string | null },
    status: "processing" | "active",
  ): Promise<SlackApiResult> {
    const previous = this.statusChains.get(target.key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.setStatus(target, status));
    this.statusChains.set(target.key, next);
    void next
      .finally(() => {
        if (this.statusChains.get(target.key) === next) this.statusChains.delete(target.key);
      })
      .catch(() => undefined);
    return next;
  }

  private clearRefresh(entry: StatusEntry | undefined): void {
    if (!entry?.timer) return;
    clearTimeout(entry.timer);
    entry.timer = null;
  }

  private scheduleRefresh(entry: StatusEntry, botId: string | null): void {
    if (entry.timer || !entry.turns.size) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (!entry.turns.size) return;
      void this.queueStatus(
        {
          key: entry.key,
          channel: entry.channel,
          thread: entry.thread,
          botId,
        },
        "processing",
      )
        .catch((error) => log("warn", "agent-status-refresh", errorMessage(error)))
        .finally(() => {
          if (entry.turns.size) this.scheduleRefresh(entry, botId);
        });
    }, AGENT_STATUS_REFRESH_MS);
    entry.timer.unref?.();
  }

  async start(ctx: SlackContext): Promise<ProgressMark | null> {
    const target = this.statusTarget(ctx);
    if (!target || !this.slackWorkspace.apiForBot(target.botId)) return null;
    const turnId = String(ctx.turnId ?? ctx.messageId ?? `turn-${Date.now()}`);
    let entry = this.statuses.get(target.key);
    if (!entry) {
      entry = {
        key: target.key,
        channel: target.channel,
        thread: target.thread,
        turns: new Set(),
        timer: null,
      };
      this.statuses.set(target.key, entry);
    }
    entry.turns.add(turnId);
    const res = await this.queueStatus(target, "processing");
    this.scheduleRefresh(entry, target.botId);
    return res.ok ? { mode: "agent_session", messageId: target.thread, name: null } : null;
  }

  async finish(ctx: SlackContext): Promise<void> {
    const target = this.statusTarget(ctx);
    if (!target) return;
    const turnId = String(ctx.turnId ?? ctx.messageId ?? `turn-${Date.now()}`);
    const entry = this.statuses.get(target.key);
    if (entry) {
      entry.turns.delete(turnId);
      if (entry.turns.size) return;
      this.clearRefresh(entry);
      this.statuses.delete(target.key);
      await this.queueStatus(target, "active");
      return;
    }
    const progress = ctx.progress as SlackProgress | null | undefined;
    if (progress?.mode === "agent_session") await this.queueStatus(target, "active");
  }
}
