import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderPrompt } from "../shared/prompt.mjs";
import { CONVERSATION_RELOAD_IDLE_MS } from "../shared/limits.mjs";
import { LOOP_DOC } from "../config.mjs";

export const MESSAGES_DIR = "messages";

export const MESSAGE_FILE = "message.md";
export const DEVELOPER_IDENTITY = "developer-identity.md";
export const DEVELOPER_DELIVERY = "developer-delivery.md";
export const DEVELOPER_CONVERSATION = "developer-conversation.md";
export const DEVELOPER_NOTICE = "developer-notice.md";
export const DEVELOPER_LOOP_DELIVERY = "developer-loop-delivery.md";
export const RELAY_LOOP = "relay-loop.md";
export const RELAY_TASK = "relay-task.md";
export const SCHEDULED_FILE = "scheduled.md";
export const SOUL_FILE = "soul.md";

/** Notice ids in prompts/CLI are the integer primary key; `ntc-N` is a parse alias only. */
export function noticeIdForPrompt(id) {
  const raw = String(id ?? "").trim();
  if (!raw) return "";
  const stripped = raw.replace(/^ntc-/i, "");
  const n = Number(stripped);
  return Number.isInteger(n) && n > 0 ? String(n) : stripped;
}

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

  function loopLabel(loop) {
    const id = String(loop?.id ?? "").trim();
    const title = String(loop?.title ?? "").trim();
    return title && title !== id ? `${id} · ${title}` : id;
  }

  function threadRead(inbound) {
    const channel = String(inbound?.channel ?? "").trim();
    const thread = String(inbound?.replyTo ?? inbound?.thread ?? "").trim();
    const through = String(inbound?.messageId ?? "").trim();
    const parts = [];
    if (channel) parts.push(`--channel ${channel}`);
    if (thread) parts.push(`--thread ${thread}`);
    if (through) parts.push("--through <ts>");
    return parts.length ? ` ${parts.join(" ")}` : "";
  }

  function values({ adapter, inbound, notice = null, loop = null, soul = null, extra = null, reload = null }) {
    const authorBotId = inbound?.authorBotId ?? null;
    const username = inbound?.authorUsername ?? authorBotId ?? "unknown";
    const userId = String(inbound?.authorId ?? "");
    const userType = inbound?.authorType ?? (authorBotId ? "bot" : "human");
    const selfLabel = String(adapter.identityFor(inbound?.botId) ?? "");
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
        .filter((file) => !String(file?.mime ?? "").startsWith("image/") && file?.kind !== "image")
        .map((file) => String(file?.path ?? ""))
        .filter(Boolean)
        .join("\n"),
      channel: String(inbound?.channel ?? ""),
      thread: String(inbound?.replyTo ?? inbound?.thread ?? ""),
      workspace: String(adapter.workspaceFor(inbound?.botId) ?? ""),
      notice_id: noticeIdForPrompt(notice?.id),
      loop_prompt: String(loop?.prompt ?? "").trim(),
      loop_label: loopLabel(loop),
      loop_round: String(Number(loop?.round ?? 0)),
      loop_trigger: String(loop?.trigger ?? "").trim(),
      loop_last: String(loop?.last ?? "").trim() || "-",
      loop_bot: String(loop?.botId ?? "").trim() || "pi",
      loop_dir: String(loop?.dir ?? "").trim(),
      loop_doc: LOOP_DOC,
      soul_name: String(soul?.name ?? "").trim(),
      soul_content: String(soul?.content ?? ""),
      reload_reason: String(reload?.reason ?? "").trim(),
      reload_idle_minutes: String(reload?.reason ?? "") === "idle" ? String(Math.round(CONVERSATION_RELOAD_IDLE_MS / 60_000)) : "",
      reload_previous: String(reload?.previous ?? "").trim(),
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

  // Drop optional inner tags from the message tree before rendering.
  function dropInner(template, tag) {
    return template.replace(new RegExp(`\\s*<${tag}>[\\s\\S]*?</${tag}>`, "g"), "");
  }

  // The soul block wraps user-authored text. It is rendered on its own and then joined,
  // never re-read as a template: a soul body may legitimately contain `{{…}}` and must
  // not have the prompt's values substituted into it. renderPrompt, not render(), so
  // those braces do not read as an unresolved placeholder in the log.
  function soulBlock(v) {
    if (!String(v.soul_content ?? "").trim()) return "";
    return renderPrompt(read(SOUL_FILE), v).trim();
  }

  function messageBlock(v) {
    let template = read(MESSAGE_FILE);
    if (!String(v.message_ts ?? "").trim()) template = dropInner(template, "ts");
    if (!String(v.text ?? "").trim()) template = dropInner(template, "content");
    if (!String(v.attachments ?? "").trim()) template = dropInner(template, "attachments");
    return render(template, v, "message").trim();
  }

  function block(file, v, label = file) {
    return render(read(file), v, label).trim();
  }

  // The cold-start note rides on the first turn of a reset session. It is not a
  // message: it says why the context is empty and where to rebuild it from. When the
  // dropped handle is unknown (only a session file, or a flag set before a restart),
  // the sentence naming it is dropped instead of printing an empty id.
  function reloadBlock(v) {
    if (!String(v.reload_reason ?? "").trim()) return "";
    let template = read(join(MESSAGES_DIR, "reload.md"));
    if (!String(v.reload_idle_minutes ?? "").trim()) template = template.replace(/<idle>[\s\S]*?<\/idle>/, "");
    if (!String(v.reload_previous ?? "").trim()) template = dropInner(template, "previous");
    return render(template, v, "reload").trim();
  }

  function joinBlocks(parts) {
    return parts.filter(Boolean).join("\n\n");
  }

  function identityBlock(v) {
    let template = read(DEVELOPER_IDENTITY);
    if (!String(v.conversation_id ?? "").trim()) template = dropInner(template, "conversation_id");
    return render(template, v, "developer-identity").trim();
  }

  function conversationBlocks(v) {
    return joinBlocks([
      identityBlock(v),
      block(DEVELOPER_DELIVERY, v, "developer-delivery"),
      block(DEVELOPER_CONVERSATION, v, "developer-conversation"),
    ]);
  }

  function relayLoopBlock(v) {
    let template = read(RELAY_LOOP);
    if (!String(v.loop_trigger ?? "").trim()) template = dropInner(template, "trigger");
    if (!String(v.loop_round_id ?? "").trim()) template = dropInner(template, "loop_round_id");
    if (!String(v.loop_dir ?? "").trim()) template = dropInner(template, "loop_dir");
    return render(template, v, "relay-loop").trim();
  }

  function compose({ entry, adapter, inbound, notice = null, loop = null, soul = null, extra = null, reload = null }) {
    const v = values({ adapter, inbound, notice, loop, soul, extra, reload });
    if (entry === "loop") {
      const task = render(read(RELAY_TASK), { ...v, task_kind: "loop", task_body: v.loop_prompt }, "relay-task-loop").trim();
      return joinBlocks([
        relayLoopBlock(v),
        block(DEVELOPER_LOOP_DELIVERY, v, "developer-loop-delivery"),
        block(DEVELOPER_DELIVERY, v, "developer-delivery"),
        task,
      ]);
    }
    const head = entry === "notice"
      ? [messageBlock(v), block(DEVELOPER_NOTICE, v, "developer-notice")]
      : [messageBlock(v)];
    // The soul opens the prompt: the voice frames the message and everything after it,
    // while identity/delivery/conversation still close it and keep precedence.
    // A cold start sits between the message and those blocks: read the context first,
    // then answer the message above.
    return joinBlocks([soulBlock(v), ...head, reloadBlock(v), conversationBlocks(v)]);
  }

  function turnMessage({ adapter, inbound }) {
    return messageBlock(values({ adapter, inbound }));
  }

  // A message that arrives mid-turn is the turn's own message block, plus one note saying
  // it joined a round already running: the session must not read it as a new round.
  function steerMessage({ adapter, inbound }) {
    const v = values({ adapter, inbound });
    return joinBlocks([messageBlock(v), render(read(join(MESSAGES_DIR, "steer.md")), v, "steer").trim()]);
  }

  // Warm schedule/wake only: missing session fails before compose (log + notice).
  // `full` is ignored — cold common splice is gone.
  function scheduled({ adapter, inbound, task_kind = "", schedule_name = "", schedule_at = "", schedule_late_seconds = "", brief, full: _full = false }) {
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
    conversation: (args) => compose({ ...args, entry: "conversation" }),
    noticeReply: (args) => compose({ ...args, entry: "notice" }),
    loopRound: (args) => compose({ ...args, entry: "loop" }),
  };
}
