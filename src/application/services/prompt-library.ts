import { renderPrompt } from "../../domain/shared/prompt.ts";
import type { PromptStore } from "../contracts/prompt-store.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import type { Notice } from "../../domain/notices/types.ts";

export interface PromptInbound {
  text?: string;
  rootText?: string;
  channel?: string | null;
  authorId?: string | null;
  authorUsername?: string | null;
  authorType?: string | null;
  authorBotId?: string | null;
  mentioned?: string[];
  dedupeId?: string;
  name?: string | null;
  promptFile?: string | null;
  messageId?: string | null;
  thread?: string | null;
  replyTo?: string | null;
  boundKey?: string | null;
  channelPost?: string | null;
  attachments?: unknown[];
  botId?: string | null;
  key?: string;
  session?: string | null;
  noticeId?: string | null;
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

export type PromptValues = {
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
  brief?: string;
};

export interface PromptArgs {
  adapter: PlatformAdapter;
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
  log?: Log;
  cli?: string;
  configDir?: string;
}

export function createPrompts({
  store,
  dir,
  userDir = null,
  log = () => {},
  cli = "agent-relay",
  configDir = "~/.config/agent-relay",
}: PromptsDeps) {
  void userDir;
  const promptStore: PromptStore = store;

  function read(name: string): string {
    return promptStore.read(name);
  }

  function message(name: string): string {
    return read(joinPath(MESSAGES_DIR, name)).trim();
  }

  function loopLabel(loop: PromptLoop | null | undefined): string {
    const id = String(loop?.id ?? "").trim();
    const title = String(loop?.title ?? "").trim();
    return title && title !== id ? `${id} · ${title}` : id;
  }

  function threadRead(inbound: PromptInbound | null | undefined): string {
    const channel = String(inbound?.channel ?? "").trim();
    const thread = String(inbound?.replyTo ?? inbound?.thread ?? "").trim();
    const through = String(inbound?.messageId ?? "").trim();
    const parts = [];
    if (channel) parts.push(`--channel ${channel}`);
    if (thread) parts.push(`--thread ${thread}`);
    if (through) parts.push("--through <ts>");
    return parts.length ? ` ${parts.join(" ")}` : "";
  }

  function values({
    adapter,
    inbound,
    notice = null,
    loop = null,
    soul = null,
    extra = null,
    reload = null,
  }: PromptArgs): PromptValues {
    const authorBotId = inbound?.authorBotId ?? null;
    const username = inbound?.authorUsername ?? authorBotId ?? "unknown";
    const userId = String(inbound?.authorId ?? "");
    const userType = inbound?.authorType ?? (authorBotId ? "bot" : "human");
    const selfLabel = String(adapter.identityFor(String(inbound?.botId ?? "")) ?? "");
    const selfCut = selfLabel.lastIndexOf(":");
    const selfUserId = selfCut > 0 ? selfLabel.slice(selfCut + 1) : "unknown";
    return {
      platform: adapter.name,
      cli,
      config_dir: configDir,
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
      loop_label: loopLabel(loop),
      loop_round: String(Number(loop?.round ?? 0)),
      loop_last: String(loop?.last ?? "").trim() || "-",
      loop_prompt_file: String(loop?.promptFile ?? "").trim(),
      soul_name: String(soul?.name ?? "").trim(),
      soul_content: String(soul?.content ?? ""),
      reload_reason: String(reload?.reason ?? "").trim(),
      prompts_dir: dir,
      key: inbound?.key ?? "",
      thread_read: threadRead(inbound),
      message_ts: String(inbound?.messageId ?? "").trim(),
      ...(extra ?? {}),
    };
  }

  function render(template: string, v: PromptValues, label: string): string {
    const text = renderPrompt(template, v);
    if (text.includes("{{"))
      log("warn", "prompt", label, "rendered prompt still holds an unresolved placeholder");
    return text;
  }

  // Drop optional inner tags from the message tree before rendering.
  function dropInner(template: string, tag: string): string {
    return template.replace(new RegExp(`\\s*<${tag}>[\\s\\S]*?</${tag}>`, "g"), "");
  }

  // The soul block wraps user-authored text. It is rendered on its own and then joined,
  // never re-read as a template: a soul body may legitimately contain `{{…}}` and must
  // not have the prompt's values substituted into it. renderPrompt, not render(), so
  // those braces do not read as an unresolved placeholder in the log.
  function soulBlock(v: PromptValues): string {
    if (!String(v.soul_content ?? "").trim()) return "";
    return renderPrompt(read(SOUL_FILE), v).trim();
  }

  function messageBlock(v: PromptValues): string {
    let template = read(MESSAGE_FILE);
    if (!String(v.message_ts ?? "").trim()) template = dropInner(template, "ts");
    if (!String(v.text ?? "").trim()) template = dropInner(template, "content");
    if (!String(v.attachments ?? "").trim()) template = dropInner(template, "attachments");
    return render(template, v, "message").trim();
  }

  function block(file: string, v: PromptValues, label: string = file): string {
    return render(read(file), v, label).trim();
  }

  // The cold-start note rides on the first turn of a reset session. It is not a
  // message: it says why the context is empty and where to rebuild it from. When the
  // dropped handle is unknown (only a session file, or a flag set before a restart),
  // the sentence naming it is dropped instead of printing an empty id.
  function reloadBlock(v: PromptValues): string {
    if (!String(v.reload_reason ?? "").trim()) return "";
    return render(read(joinPath(MESSAGES_DIR, "reload.md")), v, "reload").trim();
  }

  function joinBlocks(parts: Array<string | null | undefined>): string {
    return parts.filter(Boolean).join("\n\n");
  }

  function identityBlock(v: PromptValues): string {
    const template = read(DEVELOPER_IDENTITY);
    return render(template, v, "developer-identity").trim();
  }

  function conversationBlocks(v: PromptValues): string {
    return joinBlocks([
      identityBlock(v),
      block(DEVELOPER_DELIVERY, v, "developer-delivery"),
      block(DEVELOPER_CONVERSATION, v, "developer-conversation"),
    ]);
  }

  function relayLoopBlock(v: PromptValues): string {
    return render(read(RELAY_LOOP), v, "relay-loop").trim();
  }

  function compose({
    entry,
    adapter,
    inbound,
    notice = null,
    loop = null,
    soul = null,
    extra = null,
    reload = null,
  }: PromptArgs & { entry?: string }): string {
    const v = values({ adapter, inbound, notice, loop, soul, extra, reload });
    if (entry === "loop") {
      return joinBlocks([
        relayLoopBlock(v),
        block(DEVELOPER_LOOP_DELIVERY, v, "developer-loop-delivery"),
        block(DEVELOPER_DELIVERY, v, "developer-delivery"),
      ]);
    }
    const head =
      entry === "notice"
        ? [messageBlock(v), block(DEVELOPER_NOTICE, v, "developer-notice")]
        : [messageBlock(v)];
    // The soul opens the prompt: the voice frames the message and everything after it,
    // while identity/delivery/conversation still close it and keep precedence.
    // A cold start sits between the message and those blocks: read the context first,
    // then answer the message above.
    return joinBlocks([soulBlock(v), ...head, reloadBlock(v), conversationBlocks(v)]);
  }

  function turnMessage({
    adapter,
    inbound,
  }: {
    adapter: PlatformAdapter;
    inbound: PromptInbound;
  }): string {
    return messageBlock(values({ adapter, inbound }));
  }

  // A message that arrives mid-turn is the turn's own message block, plus one note saying
  // it joined a round already running: the session must not read it as a new round.
  function steerMessage({
    adapter,
    inbound,
  }: {
    adapter: PlatformAdapter;
    inbound: PromptInbound;
  }): string {
    const v = values({ adapter, inbound });
    return joinBlocks([
      messageBlock(v),
      render(read(joinPath(MESSAGES_DIR, "steer.md")), v, "steer").trim(),
    ]);
  }

  // Warm schedule/wake only: missing session fails before compose (log + notice).
  // `full` is ignored — cold common splice is gone.
  function scheduled({
    adapter,
    inbound,
    task_kind = "",
    schedule_name = "",
    schedule_at = "",
    schedule_late_seconds = "",
    brief,
    full: _full = false,
  }: ScheduledPromptArgs): string {
    void _full;
    const v = values({ adapter, inbound });
    v.task_kind = String(task_kind ?? "").trim();
    v.schedule_name = String(schedule_name ?? "").trim();
    v.schedule_at = String(schedule_at ?? "").trim();
    v.schedule_late_seconds = String(schedule_late_seconds ?? "").trim();
    v.brief = String(brief ?? "").trim();
    let template = read(SCHEDULED_FILE);
    if (!v.schedule_name) template = dropInner(template, "name");
    if (!v.schedule_at) template = dropInner(template, "at");
    if (!v.schedule_late_seconds) template = dropInner(template, "late");
    return render(template, v, "scheduled").trim();
  }

  function restartPrompt() {
    return message("restart.md");
  }

  return {
    read,
    message,
    compose,
    turnMessage,
    steerMessage,
    scheduled,
    restartPrompt,
    conversation: (args: PromptArgs) => compose({ ...args, entry: "conversation" }),
    noticeReply: (args: PromptArgs) => compose({ ...args, entry: "notice" }),
    loopRound: (args: PromptArgs) => compose({ ...args, entry: "loop" }),
  };
}

export type PromptLibrary = ReturnType<typeof createPrompts>;
