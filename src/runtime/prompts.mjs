import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderPrompt } from "../shared/prompt.mjs";

export const SECTIONS_DIR = "sections";
export const MESSAGES_DIR = "messages";

export const COMMON_FILE = "10-common.md";
export const PLATFORM_FILE = { slack: "20-platform-slack.md" };
export const ENTRY_FILE = {
  conversation: "30-entry-conversation.md",
  notice: "31-entry-notice.md",
  loop: "32-entry-loop.md",
};



const EMPTY_LABEL_LINE = /^[^：:]+[：:]\s*$/;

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
    return {
      platform,
      cli,
      config_dir: configDir,
      surface: adapter?.surface ?? "本会话",
      self: adapter?.identityFor?.(inbound?.botId) ?? "未提供",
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

  // The numbers name the layer, not the order: the task opens the prompt, the shared
  // rules sit in the middle, and the platform's reply rules close it.
  function compose({ entry, platform, adapter, inbound, notice = null, loop = null }) {
    const platformFile = PLATFORM_FILE[platform] ?? `20-platform-${platform}.md`;
    const parts = [ENTRY_FILE[entry], COMMON_FILE, platformFile].map(section).filter(Boolean);
    return render(parts.join("\n\n"), values({ platform, adapter, inbound, notice, loop }), entry);
  }

  function scheduled({ platform, adapter, inbound, head = "", brief, full = false }) {
    const task = [String(head ?? "").trim(), String(brief ?? "").trim()].filter(Boolean).join("\n\n");
    if (!full) return task;
    const rules = [COMMON_FILE, PLATFORM_FILE[platform] ?? `20-platform-${platform}.md`].map(section).filter(Boolean).join("\n\n");
    return render([task, rules].filter(Boolean).join("\n\n"), values({ platform, adapter, inbound }), "scheduled");
  }

  // Only the two restart messages a human has to act on are notices; the request's
  // lifecycle goes to the log, because the caller already saw it on stdout.
  function restartExpired({ request = 0, active = 0, waited = 0 } = {}) {
    return render(message("restart-expired.md"), { request: String(request), active: String(active), waited: String(waited) }, "restart-expired").trim();
  }

  function restartFailed({ request = 0, unit = "" } = {}) {
    return render(message("restart-failed.md"), { request: String(request), unit }, "restart-failed").trim();
  }

  function budgetNotice({ minutes = 0, left = 0, job = "" } = {}) {
    return render(message("budget-notice.md"), { minutes: String(minutes), left: String(left), job }, "budget-notice").trim();
  }

  function budgetTerminated({ minutes = 0, job = "" } = {}) {
    return render(message("budget-terminated.md"), { minutes: String(minutes), job }, "budget-terminated").trim();
  }

  // The receipt for a terminated round. Facts only: which round, how long it ran,
  // and whether the stop was cut at the last progress or at the stop itself.
  function terminated({ action = "cancel", kind = "conversation", stalled = false, job = "", elapsedMinutes = 0, from = "", to = "", lastProgress = "" } = {}) {
    const name = action === "restart" ? "terminated-restart.md" : kind === "loop" ? "terminated-loop.md" : stalled ? "terminated-stalled.md" : "terminated-cancel.md";
    const text = render(
      message(name),
      {
        job,
        elapsed_minutes: String(elapsedMinutes),
        from,
        to,
        last_progress: lastProgress,
      },
      name,
    );
    return text.trim();
  }

  function restartPrompt() {
    return message("restart.md");
  }

  function identityLine(job, identity = {}) {
    const parts = [job];
    if (identity.loop) parts.push(`${identity.loop} 第 ${identity.round} 轮`);
    if (identity.elapsedMinutes) parts.push(`已跑 ${identity.elapsedMinutes} 分钟`);
    return parts.filter(Boolean).join(" · ");
  }

  function stallNotice({ task = "", round = "", stuck = "", job = "", identity = {}, lastProgress = "", silenceMinutes = 0, kind = "conversation", roundCapMinutes = 0, parkMinutes = 0 } = {}) {
    const text = render(
      message("stall-notice.md"),
      {
        task,
        round,
        stuck,
        job,
        loop: identity.loop ?? "",
        round_label: identity.round ?? "",
        key: identity.key ?? "",
        session: identity.session ?? "",
        started: identity.started ?? "",
        elapsed_minutes: identity.elapsedMinutes ?? "",
        last_progress: lastProgress,
        silence_minutes: String(silenceMinutes),
        disposition: stallDisposition({ kind, roundCapMinutes, parkMinutes }),
        identity_line: identityLine(job, identity),
      },
      "stall-notice",
    );
    return dropEmptyLabels(text);
  }

  function stallDisposition({ kind = "conversation", roundCapMinutes = 0, parkMinutes = 0 } = {}) {
    if (kind === "loop") {
      return `这条通知不停这一轮：它跑到 ${parkMinutes} 分钟会被停，会话保留，随后给一条可续的通知。`;
    }
    return `这条通知不停这一轮：它还有 ${roundCapMinutes} 分钟上限，到点就停并记下停止时间。`;
  }

  function loopRunning({ job = "", identity = {}, elapsedMinutes = "", parkMinutes = "", count = "" } = {}) {
    const text = render(
      message("loop-running.md"),
      {
        job,
        loop: identity.loop ?? "",
        round_label: identity.round ?? "",
        key: identity.key ?? "",
        session: identity.session ?? "",
        started: identity.started ?? "",
        elapsed_minutes: elapsedMinutes,
        park_minutes: parkMinutes,
        park_line: parkMinutes > 0 ? `没人管它就到 ${parkMinutes} 分钟被停，会话保留，随后给一条可续的通知。` : "没人管它就一直跑。",
        notice_count: count,
        identity_line: identityLine(job, identity),
      },
      "loop-running",
    );
    return dropEmptyLabels(text);
  }

  function loopParked({ job = "", identity = {}, elapsedMinutes = "", billedMinutes = "", lastProgress = "" } = {}) {
    const text = render(
      message("loop-parked.md"),
      {
        job,
        loop: identity.loop ?? "",
        round_label: identity.round ?? "",
        key: identity.key ?? "",
        session: identity.session ?? "",
        started: identity.started ?? "",
        elapsed_minutes: elapsedMinutes,
        billed_minutes: billedMinutes,
        last_progress: lastProgress,
        identity_line: identityLine(job, identity),
      },
      "loop-parked",
    );
    return dropEmptyLabels(text);
  }

  function dropEmptyLabels(text) {
    return text
      .split("\n")
      .filter((line) => !EMPTY_LABEL_LINE.test(line))
      .join("\n")
      .trim();
  }

  function emptyRunReply() {
    return "这条没跑完，再发一次我来接着做。";
  }

  function busyReply() {
    return "没排上：这个会话一直忙，重试停了；过会儿再发，或回一句继续。";
  }

  function interrupt() {
    return message("interrupt.md");
  }

  function emptyPrompt() {
    return render(message("empty-prompt.md"), { prompts_dir: dir }, "empty-prompt");
  }

  return {
    read,
    section,
    message,
    compose,
    scheduled,
    restartPrompt,
    stallNotice,
    loopRunning,
    loopParked,
    terminated,
    restartExpired,
    restartFailed,
    budgetNotice,
    budgetTerminated,
    interrupt,
    emptyRunReply,
    busyReply,
    emptyPrompt,
    conversation: (args) => compose({ ...args, entry: "conversation" }),
    noticeReply: (args) => compose({ ...args, entry: "notice" }),
    loopRound: (args) => compose({ ...args, entry: "loop" }),
  };
}
