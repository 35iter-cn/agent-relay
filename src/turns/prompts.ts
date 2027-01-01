import { renderPrompt } from "../shared/prompt.ts";
import type { PromptStore } from "../infra/prompts/files.ts";
import type { ChatPlatform } from "../shared/messaging.ts";
import { log } from "../shared/log.ts";
import type { Notice } from "../notices/model.ts";
import type { TurnState } from "./model.ts";

export type { PromptStore };

export interface PromptInbound extends Partial<Omit<TurnState, "noticeId">> {
  key?: string;
  session?: string | null;
  text?: string;
  noticeId?: string | number | null;
}

export interface PromptLoop {
  id?: string;
  title?: string | null;
  round?: number;
  last?: string;
  promptFile?: string;
  trigger?: string;
}

export interface PromptSoul {
  name?: string;
  content?: string;
}

export interface PromptReload {
  reason?: string;
  previous?: unknown;
}

export type PromptValues = Record<string, unknown> & {
  platform?: string;
  cli?: string;
  config_dir?: string;
  surface?: string;
  self_username?: string;
  self_user_id?: string;
  username?: string;
  user_id?: string;
  user_type?: string;
  channel?: string;
  thread?: string;
  workspace?: string;
  notice_id?: string;
  loop_label?: string;
  loop_round?: string;
  loop_last?: string;
  loop_prompt_file?: string;
  soul_name?: string;
  soul_content?: unknown;
  reload_reason?: unknown;
  prompts_dir?: string;
  key?: string;
  thread_read?: string;
  message_ts?: unknown;
  text?: unknown;
  attachments?: unknown;
  task_kind?: string;
  schedule_name?: string;
  schedule_at?: string;
  schedule_late_seconds?: string;
  schedule_ts?: string;
  brief?: string;
};

export interface PromptArgs {
  adapter: ChatPlatform;
  inbound: PromptInbound;
  notice?: Notice | null;
  loop?: PromptLoop | null;
  soul?: PromptSoul | null;
  extra?: Record<string, unknown> | null;
  reload?: PromptReload | null;
}

export interface ScheduledPromptArgs extends PromptArgs {
  task_kind?: string;
  schedule_name?: string;
  schedule_at?: string;
  schedule_late_seconds?: string;
  schedule_ts?: string;
  brief?: string;
  full?: boolean;
}

const joinPath = (...parts: string[]) => parts.filter(Boolean).join("/");

export const MESSAGES_DIR = "messages";

export const MESSAGE_FILE = "message.md";
export const DEVELOPER_IDENTITY = "developer-identity.md";
export const DEVELOPER_DELIVERY = "developer-delivery.md";
export const DEVELOPER_CONVERSATION = "developer-conversation.md";
export const DEVELOPER_NOTICE = "developer-notice.md";
export const DEVELOPER_LOOP_DELIVERY = "developer-loop-delivery.md";
export const RELAY_LOOP = "relay-loop.md";
export const SCHEDULED_FILE = "scheduled.md";
export const SOUL_FILE = "soul.md";

/** Notice ids in prompts/CLI are the integer primary key; `ntc-N` is a parse alias only. */
export function noticeIdForPrompt(id: unknown): string {
  const raw = String(id ?? "").trim();
  if (!raw) return "";
  const stripped = raw.replace(/^ntc-/i, "");
  const n = Number(stripped);
  return Number.isInteger(n) && n > 0 ? String(n) : stripped;
}

export interface PromptsDeps {
  store: PromptStore;
  dir: string;
  userDir?: string | null;
  cli?: string;
  configDir?: string;
}

export class Prompts {
  private dir;
  private userDir;
  private cli;
  private configDir;
  private promptStore: PromptStore;
  constructor(private readonly deps: PromptsDeps) {
    this.promptStore = this.deps.store;
    this.dir = this.deps.dir;
    this.userDir = this.deps.userDir ?? null;
    this.cli = this.deps.cli ?? "agent-relay";
    this.configDir = this.deps.configDir ?? "~/.config/agent-relay";
    void this.userDir;
  }
  read = (name: string): string => {
    return this.promptStore.read(name);
  };
  message = (name: string): string => {
    return this.read(joinPath(MESSAGES_DIR, name)).trim();
  };
  loopLabel = (loop: PromptLoop | null | undefined): string => {
    const id = String(loop?.id ?? "").trim();
    const title = String(loop?.title ?? "").trim();
    return title && title !== id ? `${id} · ${title}` : id;
  };
  threadRead = (inbound: PromptInbound | null | undefined): string => {
    const channel = String(inbound?.channel ?? "").trim();
    const thread = String(inbound?.replyTo ?? inbound?.thread ?? "").trim();
    const through = String(inbound?.messageId ?? "").trim();
    const parts = [];
    if (channel) parts.push(`--channel ${channel}`);
    if (thread) parts.push(`--thread ${thread}`);
    if (through) parts.push("--through <ts>");
    return parts.length ? ` ${parts.join(" ")}` : "";
  };
  values = ({
    adapter,
    inbound,
    notice = null,
    loop = null,
    soul = null,
    extra = null,
    reload = null,
  }: PromptArgs): PromptValues => {
    const authorBotId = inbound?.authorBotId ?? null;
    const username = inbound?.authorUsername ?? authorBotId ?? "unknown";
    const userId = String(inbound?.authorId ?? "");
    const userType = inbound?.authorType ?? (authorBotId ? "bot" : "human");
    const selfLabel = String(adapter.identityFor(String(inbound?.botId ?? "")) ?? "");
    const selfCut = selfLabel.lastIndexOf(":");
    const selfUserId = selfCut > 0 ? selfLabel.slice(selfCut + 1) : "unknown";
    return {
      platform: adapter.name,
      cli: this.cli,
      config_dir: this.configDir,
      surface: adapter?.surface ?? "",
      self_username: inbound?.botId ?? "unknown",
      self_user_id: selfUserId,
      username,
      user_id: userId,
      user_type: userType,
      text: inbound?.text ?? "",
      attachments: (Array.isArray(inbound?.attachments) ? inbound.attachments : [])
        .filter((file) => {
          if (!file || typeof file !== "object") return false;
          const item = file as { mime?: unknown; kind?: unknown };
          return !String(item.mime ?? "").startsWith("image/") && item.kind !== "image";
        })
        .map((file) => String((file as { path?: unknown }).path ?? ""))
        .filter(Boolean)
        .join("\n"),
      channel: String(inbound?.channel ?? ""),
      thread: String(inbound?.replyTo ?? inbound?.thread ?? ""),
      workspace: String(adapter.workspaceFor(String(inbound?.botId ?? "")) ?? ""),
      notice_id: noticeIdForPrompt(notice?.id),
      loop_label: this.loopLabel(loop),
      loop_round: String(Number(loop?.round ?? 0)),
      loop_last: String(loop?.last ?? "").trim() || "-",
      loop_prompt_file: String(loop?.promptFile ?? "").trim(),
      soul_name: String(soul?.name ?? "").trim(),
      soul_content: String(soul?.content ?? ""),
      reload_reason: String(reload?.reason ?? "").trim(),
      prompts_dir: this.dir,
      key: inbound?.key ?? "",
      thread_read: this.threadRead(inbound),
      message_ts: String(inbound?.messageId ?? "").trim(),
      ...(extra ?? {}),
    };
  };
  render = (template: string, v: PromptValues, label: string): string => {
    const text = renderPrompt(template, v);
    if (text.includes("{{"))
      log("warn", "prompt", label, "rendered prompt still holds an unresolved placeholder");
    return text;
  };
  // Drop optional inner tags from the message tree before rendering.
  dropInner = (template: string, tag: string): string => {
    return template.replace(new RegExp(`\\s*<${tag}>[\\s\\S]*?</${tag}>`, "g"), "");
  };
  // The soul block wraps user-authored text. It is rendered on its own and then joined,
  // never re-read as a template: a soul body may legitimately contain `{{…}}` and must
  // not have the prompt's values substituted into it. renderPrompt, not render(), so
  // those braces do not read as an unresolved placeholder in the log.
  soulBlock = (v: PromptValues): string => {
    if (!String(v.soul_content ?? "").trim()) return "";
    return renderPrompt(this.read(SOUL_FILE), v).trim();
  };
  messageBlock = (v: PromptValues): string => {
    let template = this.read(MESSAGE_FILE);
    if (!String(v.message_ts ?? "").trim()) template = this.dropInner(template, "ts");
    if (!String(v.text ?? "").trim()) template = this.dropInner(template, "content");
    if (!String(v.attachments ?? "").trim()) template = this.dropInner(template, "attachments");
    return this.render(template, v, "message").trim();
  };
  block = (file: string, v: PromptValues, label: string = file): string => {
    return this.render(this.read(file), v, label).trim();
  };
  // The cold-start note rides on the first turn of a reset session. It is not a
  // message: it says why the context is empty and where to rebuild it from. When the
  // dropped handle is unknown (only a session file, or a flag set before a restart),
  // the sentence naming it is dropped instead of printing an empty id.
  reloadBlock = (v: PromptValues): string => {
    if (!String(v.reload_reason ?? "").trim()) return "";
    return this.render(this.read(joinPath(MESSAGES_DIR, "reload.md")), v, "reload").trim();
  };
  joinBlocks = (parts: Array<string | null | undefined>): string => {
    return parts.filter(Boolean).join("\n\n");
  };
  identityBlock = (v: PromptValues): string => {
    const template = this.read(DEVELOPER_IDENTITY);
    return this.render(template, v, "developer-identity").trim();
  };
  conversationBlocks = (v: PromptValues): string => {
    return this.joinBlocks([
      this.identityBlock(v),
      this.block(DEVELOPER_DELIVERY, v, "developer-delivery"),
      this.block(DEVELOPER_CONVERSATION, v, "developer-conversation"),
    ]);
  };
  relayLoopBlock = (v: PromptValues): string => {
    return this.render(this.read(RELAY_LOOP), v, "relay-loop").trim();
  };
  compose = ({
    entry,
    adapter,
    inbound,
    notice = null,
    loop = null,
    soul = null,
    extra = null,
    reload = null,
  }: PromptArgs & { entry?: string }): string => {
    const v = this.values({ adapter, inbound, notice, loop, soul, extra, reload });
    if (entry === "loop") {
      return this.joinBlocks([
        this.relayLoopBlock(v),
        this.block(DEVELOPER_LOOP_DELIVERY, v, "developer-loop-delivery"),
        this.block(DEVELOPER_DELIVERY, v, "developer-delivery"),
      ]);
    }
    const head =
      entry === "notice"
        ? [this.messageBlock(v), this.block(DEVELOPER_NOTICE, v, "developer-notice")]
        : [this.messageBlock(v)];
    // The soul opens the prompt: the voice frames the message and everything after it,
    // while identity/delivery/conversation still close it and keep precedence.
    // A cold start sits between the message and those blocks: read the context first,
    // then answer the message above.
    return this.joinBlocks([
      this.soulBlock(v),
      ...head,
      this.reloadBlock(v),
      this.conversationBlocks(v),
    ]);
  };
  turnMessage = ({
    adapter,
    inbound,
  }: {
    adapter: ChatPlatform;
    inbound: PromptInbound;
  }): string => {
    return this.messageBlock(this.values({ adapter, inbound }));
  };
  // A message that arrives mid-turn is the turn's own message block, plus one note saying
  // it joined a round already running: the session must not read it as a new round.
  steerMessage = ({
    adapter,
    inbound,
  }: {
    adapter: ChatPlatform;
    inbound: PromptInbound;
  }): string => {
    const v = this.values({ adapter, inbound });
    return this.joinBlocks([
      this.messageBlock(v),
      this.render(this.read(joinPath(MESSAGES_DIR, "steer.md")), v, "steer").trim(),
    ]);
  };
  // Warm schedule/wake only: missing session fails before compose (log + notice).
  // `full` is ignored — cold common splice is gone.
  scheduled = ({
    adapter,
    inbound,
    task_kind = "",
    schedule_name = "",
    schedule_at = "",
    schedule_late_seconds = "",
    schedule_ts = "",
    brief,
    full: _full = false,
  }: ScheduledPromptArgs): string => {
    void _full;
    const v = this.values({ adapter, inbound });
    v.task_kind = String(task_kind ?? "").trim();
    v.schedule_name = String(schedule_name ?? "").trim();
    v.schedule_at = String(schedule_at ?? "").trim();
    v.schedule_late_seconds = String(schedule_late_seconds ?? "").trim();
    v.schedule_ts = String(schedule_ts ?? "").trim();
    v.brief = String(brief ?? "").trim();
    let template = this.read(SCHEDULED_FILE);
    if (!v.schedule_name) template = this.dropInner(template, "name");
    if (!v.schedule_at) template = this.dropInner(template, "at");
    if (!v.schedule_late_seconds) template = this.dropInner(template, "late");
    if (!v.schedule_ts) template = this.dropInner(template, "ts");
    return this.render(template, v, "scheduled").trim();
  };
  scheduledSteer = (args: ScheduledPromptArgs): string => {
    const v = this.values({ adapter: args.adapter, inbound: args.inbound });
    return this.joinBlocks([
      this.scheduled(args),
      this.render(this.read(joinPath(MESSAGES_DIR, "steer.md")), v, "steer").trim(),
    ]);
  };
  restartPrompt = () => {
    return this.message("restart.md");
  };
  conversation = (args: PromptArgs): string => this.compose({ ...args, entry: "conversation" });
  noticeReply = (args: PromptArgs): string => this.compose({ ...args, entry: "notice" });
  loopRound = (args: PromptArgs): string => this.compose({ ...args, entry: "loop" });
}
