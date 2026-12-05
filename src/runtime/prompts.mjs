import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderPrompt } from "../shared/prompt.mjs";

export const SECTIONS_DIR = "sections";
export const MESSAGES_DIR = "messages";

export const COMMON_FILE = "10-common.md";
export const ADDRESS_FILE = "11-address-card.md";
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

  function ctxFlags(inbound) {
    const parts = [];
    if (inbound?.chatId) parts.push(`--channel ${inbound.chatId}`);
    if (inbound?.replyTo || inbound?.threadId) parts.push(`--thread ${inbound.replyTo ?? inbound.threadId}`);
    if (inbound?.botId) parts.push(`--bot ${inbound.botId}`);
    // A wake round answers one message; anything sent after it belongs to its own job.
    if (inbound?.messageId) parts.push(`--through ${inbound.messageId}`);
    return parts.length ? ` ${parts.join(" ")}` : "";
  }

  function values({ platform, adapter, inbound, notice = null, loop = null, extra = null }) {
    const authorBotId = inbound?.authorBotId ?? null;
    const fromIdentity = authorBotId ? adapter?.identityFor?.(authorBotId) : null;
    const mentioned = (inbound?.mentioned ?? [])
      .map((id) => adapter?.identityFor?.(id))
      .filter(Boolean);
    const fromLabel = authorBotId
      ? `${fromIdentity ?? authorBotId} (bot)`
      : ["human", mentioned.length ? `mentioned: ${mentioned.join(", ")}` : ""].filter(Boolean).join(" · ");
    const replyRule = authorBotId
      ? `首行必须写 @${fromIdentity ?? authorBotId} 一整段（正文非空）；只写 @名字 不算 mention。`
      : "你是发言人时可裸回；要喊别的 bot，写 @名字:ID。";
    return {
      platform,
      cli,
      config_dir: configDir,
      surface: adapter?.surface ?? "本会话",
      self: adapter?.identityFor?.(inbound?.botId) ?? "未提供",
      from_label: fromLabel,
      reply_rule: replyRule,
      user_message: inbound?.text ?? "",
      notice_id: notice?.id ?? "",
      loop_prompt: String(loop?.prompt ?? "").trim(),
      prompts_dir: dir,
      key: inbound?.key ?? "",
      ctx_flags: ctxFlags(inbound),
      ...(extra ?? {}),
    };
  }

  function render(template, v, label) {
    const text = renderPrompt(template, v);
    if (text.includes("{{")) log("warn", "prompt", label, "rendered prompt still holds an unresolved placeholder");
    return text;
  }

  function card(v) {
    return render(section(ADDRESS_FILE), v, "address");
  }

  // Entry opens the prompt; conversation/notice then append the shared Slack common
  // block. Loop rounds are only the loop entry (quiet-word + the loop's own prompt).
  function compose({ entry, platform, adapter, inbound, notice = null, loop = null }) {
    const v = values({ platform, adapter, inbound, notice, loop });
    const parts = entry === "loop" ? [ENTRY_FILE.loop] : [ENTRY_FILE[entry], COMMON_FILE];
    if (entry !== "loop") {
      v.user_message = [card(v), String(v.user_message ?? "").trim()].filter(Boolean).join("\n\n");
    }
    return render(parts.map(section).filter(Boolean).join("\n\n"), v, entry);
  }

  function turnMessage({ platform, adapter, inbound }) {
    const v = values({ platform, adapter, inbound });
    return [card(v), String(inbound?.text ?? "").trim()].filter(Boolean).join("\n\n");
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
