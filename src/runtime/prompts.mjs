import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderPrompt } from "../shared/prompt.mjs";

export const MESSAGES_DIR = "messages";

// One file per prompt the relay can send; only common.md and message.md are spliced
// into more than one of them.
export const COMMON_FILE = "common.md";
export const MESSAGE_FILE = "message.md";
export const NOTICE_FILE = "notice.md";
export const LOOP_FILE = "loop.md";
export const SCHEDULED_FILE = "scheduled.md";


export function createPrompts({ dir, userDir = null, log = () => {}, cli = "agent-relay", configDir = "~/.config/agent-relay" }) {
  const cache = new Map();

  function read(name) {
    if (cache.has(name)) return cache.get(name);
    let text = "";
    const bases = userDir ? [userDir, dir] : [dir];
    for (const base of bases) {
      try {
        const candidate = readFileSync(join(base, name), "utf8");
        // An empty override is not an answer: fall through to the built-in file.
        if (!candidate.trim()) continue;
        text = candidate;
        break;
      } catch {}
    }
    if (!text) log("warn", "prompt", name, "missing in user and built-in prompts");
    cache.set(name, text);
    return text;
  }

  function message(name) {
    return read(join(MESSAGES_DIR, name)).trim();
  }

  // Channel and thread are stable for a (thread, bot) session, so they belong in
  // the once-per-session common block. The message ts changes every round and is
  // supplied by <message_ts> in that round's message block instead.
  // The loop entry names the round and the loop: the id alone reads like noise when a
  // title exists, so the two ride on one line, and the trigger rides with the counter.
  function loopLabel(loop) {
    const id = String(loop?.id ?? "").trim();
    const title = String(loop?.title ?? "").trim();
    return title && title !== id ? `${id} · ${title}` : id;
  }

  function loopRoundLine(loop) {
    const round = Number(loop?.round ?? 0);
    const trigger = String(loop?.trigger ?? "").trim();
    return `${round}${trigger ? `（${trigger}）` : ""}`;
  }

  function threadRead(inbound) {
    const channel = String(inbound?.chatId ?? "").trim();
    const thread = String(inbound?.replyTo ?? inbound?.threadId ?? "").trim();
    const through = String(inbound?.messageId ?? "").trim();
    const parts = [];
    if (channel) parts.push(`--channel ${channel}`);
    if (thread) parts.push(`--thread ${thread}`);
    if (through) parts.push("--through <message_ts>");
    return parts.length ? ` ${parts.join(" ")}` : "";
  }

  function values({ platform, adapter, inbound, notice = null, loop = null, extra = null }) {
    const authorBotId = inbound?.authorBotId ?? null;
    const username = inbound?.authorUsername ?? authorBotId ?? "unknown";
    const userId = String(inbound?.authorId ?? "");
    const userType = inbound?.authorType ?? (authorBotId ? "bot" : "human");
    const selfLabel = String(adapter?.identityFor?.(inbound?.botId) ?? "");
    const selfCut = selfLabel.lastIndexOf(":");
    const selfUserId = selfCut > 0 ? selfLabel.slice(selfCut + 1) : "unknown";
    return {
      platform,
      cli,
      config_dir: configDir,
      surface: adapter?.surface ?? "本会话",
      self_username: inbound?.botId ?? "unknown",
      self_user_id: selfUserId,
      username,
      user_id: userId,
      user_type: userType,
      text: inbound?.text ?? "",
      attachments: (Array.isArray(inbound?.attachments) ? inbound.attachments : [])
        .filter((file) => !String(file?.mime ?? "").startsWith("image/") && file?.kind !== "image")
        .map((file) => String(file?.path ?? ""))
        .filter(Boolean)
        .join("\n"),
      channel: String(inbound?.chatId ?? ""),
      thread: String(inbound?.replyTo ?? inbound?.threadId ?? ""),
      workspace: String(adapter?.workspaceFor?.(inbound?.botId) ?? ""),
      notice_id: notice?.id ?? "",
      loop_prompt: String(loop?.prompt ?? "").trim(),
      loop_label: loopLabel(loop),
      loop_round: loopRoundLine(loop),
      loop_last: String(loop?.last ?? "").trim() || "-",
      loop_bot: String(loop?.botId ?? "").trim() || "pi",
      prompts_dir: dir,
      key: inbound?.key ?? "",
      thread_read: threadRead(inbound),
      message_ts: String(inbound?.messageId ?? "").trim(),
      ...(extra ?? {}),
    };
  }

  function render(template, v, label) {
    const text = renderPrompt(template, v);
    if (text.includes("{{")) log("warn", "prompt", label, "rendered prompt still holds an unresolved placeholder");
    return text;
  }

  // The optional blocks are dropped from the template before rendering: the template
  // holds placeholders only, so a message body that happens to look like a tag can
  // never be eaten.
  function dropBlock(template, tag) {
    return template.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>\\s*`), "");
  }

  function messageBlock(v) {
    let template = read(MESSAGE_FILE);
    if (!String(v.message_ts ?? "").trim()) template = dropBlock(template, "message_ts");
    if (!String(v.text ?? "").trim()) template = dropBlock(template, "message_content");
    if (!String(v.attachments ?? "").trim()) template = dropBlock(template, "message_attachments");
    return render(template, v, "message").trim();
  }

  // The task block opens the prompt and the shared Slack block follows it; loop rounds
  // are only their own file (quiet-word + the loop's prompt).
  function compose({ entry, platform, adapter, inbound, notice = null, loop = null }) {
    const v = values({ platform, adapter, inbound, notice, loop });
    if (entry === "loop") return render(read(LOOP_FILE), v, "loop");
    const head = entry === "notice" ? [read(NOTICE_FILE), messageBlock(v)] : [messageBlock(v)];
    return render([...head, read(COMMON_FILE)].join("\n\n"), v, entry);
  }

  function turnMessage({ platform, adapter, inbound }) {
    return messageBlock(values({ platform, adapter, inbound }));
  }

  function scheduled({ platform, adapter, inbound, head = "", brief, full = false }) {
    const v = values({ platform, adapter, inbound });
    v.head = String(head ?? "").trim();
    v.brief = String(brief ?? "").trim();
    const round = render(read(SCHEDULED_FILE), v, "scheduled").trim();
    if (!full) return round;
    return render([round, read(COMMON_FILE)].filter(Boolean).join("\n\n"), v, "scheduled");
  }

  // Only one message template is left: the restart prompt the kernel prepends to a
  // resumed round. Everything the relay says about a failure is a code (replies.mjs).
  function restartPrompt() {
    return message("restart.md");
  }

  return {
    read,
    message,
    compose,
    turnMessage,
    scheduled,
    restartPrompt,
    conversation: (args) => compose({ ...args, entry: "conversation" }),
    noticeReply: (args) => compose({ ...args, entry: "notice" }),
    loopRound: (args) => compose({ ...args, entry: "loop" }),
  };
}
