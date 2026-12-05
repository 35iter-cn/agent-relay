import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderPrompt } from "../shared/prompt.mjs";

export const SECTIONS_DIR = "sections";
export const MESSAGES_DIR = "messages";

export const COMMON_FILE = "10-common.md";
export const SENDER_FILE = "11-message-sender.md";
export const ADDRESSED_FILE = "12-message-addressed.md";
export const MESSAGE_TS_FILE = "13-message-ts.md";
export const ENTRY_FILE = {
  conversation: "30-entry-conversation.md",
  notice: "31-entry-notice.md",
  loop: "32-entry-loop.md",
};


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

  function section(name) {
    return name ? read(join(SECTIONS_DIR, name)).trim() : "";
  }

  function message(name) {
    return read(join(MESSAGES_DIR, name)).trim();
  }

  // Channel and thread are stable for a (thread, bot) session, so they belong in
  // the once-per-session common block. The message ts changes every round and is
  // supplied by <message_ts> in that round's message block instead.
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
    const addressedRows = (Array.isArray(inbound?.mentioned) ? inbound.mentioned : [])
      .map((id) => {
        const label = String(adapter?.identityFor?.(id) ?? "");
        const cut = label.lastIndexOf(":");
        return `username: ${id}, user_id: ${cut > 0 ? label.slice(cut + 1) : "unknown"}, user_type: bot`;
      })
      .join("\n");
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
      addressed_rows: addressedRows,
      user_message: inbound?.text ?? "",
      notice_id: notice?.id ?? "",
      loop_prompt: String(loop?.prompt ?? "").trim(),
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

  function messageBlock(v) {
    const sender = render(section(SENDER_FILE), v, "sender");
    const addressed = v.addressed_rows ? render(section(ADDRESSED_FILE), v, "addressed") : "";
    const stamp = v.message_ts ? render(section(MESSAGE_TS_FILE), v, "message-ts") : "";
    const text = String(v.user_message ?? "").trim();
    const content = text ? `<message_content>\n${text}\n</message_content>` : "";
    return [sender, addressed, stamp, content].filter(Boolean).join("\n\n");
  }

  // Entry opens the prompt; conversation/notice then append the shared Slack common
  // block. Loop rounds are only the loop entry (quiet-word + the loop's own prompt).
  function compose({ entry, platform, adapter, inbound, notice = null, loop = null }) {
    const v = values({ platform, adapter, inbound, notice, loop });
    const parts = entry === "loop" ? [ENTRY_FILE.loop] : [ENTRY_FILE[entry], COMMON_FILE];
    if (entry !== "loop") {
      v.user_message = messageBlock(v);
    }
    return render(parts.map(section).filter(Boolean).join("\n\n"), v, entry);
  }

  function turnMessage({ platform, adapter, inbound }) {
    const v = values({ platform, adapter, inbound });
    return messageBlock(v);
  }

  function scheduled({ platform, adapter, inbound, head = "", brief, full = false }) {
    const task = [String(head ?? "").trim(), String(brief ?? "").trim()].filter(Boolean).join("\n\n");
    if (!full) return task;
    const rules = section(COMMON_FILE);
    return render([task, rules].filter(Boolean).join("\n\n"), values({ platform, adapter, inbound }), "scheduled");
  }

  // Only one message template is left: the restart prompt the kernel prepends to a
  // resumed round. Everything the relay says about a failure is a code (replies.mjs).
  function restartPrompt() {
    return message("restart.md");
  }

  return {
    read,
    section,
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
