import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { withHead } from "../../../domain/notices/title.ts";
import { looksLikeChannelId, noticeGroups, resolveNoticeTarget } from "../../slack/notice-target.ts";
import { messageText } from "../../../domain/replies.ts";
import { createPlatform } from "../../slack/platform.ts";
import { createLog } from "../../../infra/logging/log.ts";
import { ioOf, refuse } from "../io.ts";
import { parseCommand } from "../engine.ts";
import { renderHelp } from "../help.ts";
import { readNoticeText, sendCommand } from "../plumbing.ts";

const NOTICE_VERBS = [
  {
    verb: "emit",
    usage: "notice emit --text <text>|-|@file [--title <text>] [--channel <group|channel-id>] [--thread <ts>]",
    detail: [
      "--text is the body: inline, `-` for stdin, `@path` for a file",
      "--channel takes a configured group name or a channel id; a bare --thread resolves to that thread's own channel",
      "--title is the line above the body, optional",
      "a notice is not a reply: nothing is delivered into a conversation unless a human answers it",
    ],
    example: 'agent-relay notice emit --text "mirror updated" --channel system',
  },
  { verb: "get", usage: "notice get <id>", detail: ["the body of one notice by its integer id (ntc-N still accepted)", "then its prompt when it has one"], example: "agent-relay notice get 1" },
];

const NOTICE_SECTIONS = [
  {
    heading: "address",
    lines: [
      "a configured group name → that group's channel",
      "a channel id → there directly",
      "a bare --thread → the thread's own channel, from conversation state, then the thread cache; refused when neither knows it",
    ],
  },
  { heading: "exit", lines: ["0 delivered or printed | 3 refused:<reason>"] },
];

const NOTICE_SUMMARY = ["one notice, posted where its group says, or read back by id", "emit posts; get reads what was posted"];

function noticeHelp() {
  return renderHelp({ title: "agent-relay notice — a notice posted, or read back", summary: NOTICE_SUMMARY, verbs: NOTICE_VERBS, sections: NOTICE_SECTIONS });
}

export function parseNoticeId(id: any) {
  const raw = String(id ?? "").trim();
  if (!raw) return null;
  const stripped = raw.replace(/^ntc-/i, "");
  const n = Number(stripped);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * A notice body lives in the SQLite notices table now; the JSON snapshot stopped being
 * written when the daemon moved to the database, so there is nothing to fall back to.
 * A missing database is reported as such instead of as "this notice has no body".
 */
export function readNotice(stateDbFile: any, id: any) {
  const seq = parseNoticeId(id);
  if (seq == null) return { error: "notice-id-invalid" };
  if (!stateDbFile || !existsSync(stateDbFile)) return { error: "no-state-db" };
  try {
    const db = new Database(stateDbFile, { readonly: true });
    try {
      const row = db.query("SELECT id, text, prompt FROM notices WHERE id = ?").get(seq) as any;
      if (!row) return { notice: null };
      const text = row.text ?? "";
      const prompt = row.prompt ?? "";
      if (!String(text).trim() && !String(prompt).trim()) return { notice: null };
      return { notice: { id: String(row.id), text, prompt } };
    } finally {
      db.close();
    }
  } catch {
    return { error: "state-db-unreadable" };
  }
}

/** Flags `notice emit` accepts; every other name is refused, not silently ignored. */
const NOTICE_EMIT_FLAGS = new Set(["text", "title", "channel", "thread"]);

export function unknownNoticeFlag(flags: any, allowed: any = NOTICE_EMIT_FLAGS) {
  return Object.keys(flags ?? {}).find((name: any) => !allowed.has(name)) ?? null;
}

export async function emitNotice(config: any, text: any, { title = "", group = "", channel = null, thread = null, code = "N9000", at = Date.now(), log = createLog(), adapter = null, dispatch = sendCommand }: any = {}) {
  const head = messageText(code, at, title ? { title } : {});
  const sentAt = new Date(at).toISOString();
  const sent = await dispatch(config, { op: "emit", head, text, group, channel, thread, at: sentAt }).catch((error: any) => {
    log("warn", "notice-command", String(error?.message ?? error));
    return { delivered: false };
  });
  // A refusal is the daemon saying it did not post: posting it here anyway would send
  // the notice the daemon just rejected.
  if (sent?.result?.refused) return { delivered: false, refused: sent.result.refused };
  if (sent?.result?.ok === false) return { delivered: false, refused: "failed" };
  if (sent?.delivered) return { delivered: true };
  // No daemon: resolve the target from config and the thread cache, then post it
  // directly. There is no state document to consult — the daemon owns that.
  const target = resolveNoticeTarget(config, { channel: channel || group || "", thread: thread ?? "", state: null });
  if (target.refused) return { delivered: false, refused: target.refused };
  const poster = adapter ?? createPlatform({ config, log });
  const posted = await poster.postNotice(withHead(head, text), { group: target.group ?? "", channel: target.channel ?? null, thread });
  return { delivered: false, messageId: posted?.messageId ?? null, channel: posted?.channel ?? null };
}

export async function handleNoticeCommand(rest: any, config: any, log: any, deps: any = {}) {
  const parsed = parseCommand(noticeDescriptor, rest, deps);
  if (!parsed) return;
  return noticeCommand(parsed, config, log, deps);
}

async function noticeCommand({ verb, positional, flags }: any, config: any, log: any, deps: any = {}) {
  const io = ioOf(deps);
  const reject = (reason: any) => refuse(reason, { io });
  if (verb === "get") {
    const unknown = unknownNoticeFlag(flags, new Set());
    const id = positional[0] ?? "";
    if (unknown) return reject(`unknown-flag --${unknown}`);
    if (!id) return reject("notice-id-required");
    const stateDbFile = typeof config.stateDb === "function" ? config.stateDb() : config.stateDb ?? null;
    const { notice, error } = readNotice(stateDbFile, id);
    if (error) return reject(error);
    if (!notice) return reject("no-payload");
    const body = String(notice.text ?? "").trim();
    const prompt = String(notice.prompt ?? "").trim();
    io.stdout.write([body, prompt].filter(Boolean).join("\n\n---\n\n") + "\n");
    return;
  }
  if (verb !== "emit") return reject("unknown-verb");
  const unknown = unknownNoticeFlag(flags);
  if (unknown) return reject(`unknown-flag --${unknown}`);
  const title = typeof flags.title === "string" ? flags.title.trim() : "";
  const channel = typeof flags.channel === "string" ? flags.channel.trim() : "";
  const thread = typeof flags.thread === "string" ? flags.thread.trim() : "";
  // the channel's shape is a fact in the config; catch it here once; thread ownership is only known by the db in the daemon's hand.
  if (channel && !noticeGroups(config)[channel] && !looksLikeChannelId(channel)) return reject("bad-channel");
  const { text, error } = await readNoticeText(flags.text);
  if (error || !text) return reject(error ?? "text-required");
  const result = await emitNotice(config, text, {
    title,
    channel: channel || null,
    thread: thread || null,
    log,
    adapter: deps.adapter ?? null,
    dispatch: deps.sendCommand,
  });
  if (result.refused) return reject(result.refused);
  io.stdout.write(`${result.delivered ? "delivered" : `sent ${result.messageId ? 1 : 0}`}\n`);
}

export const noticeDescriptor = {
  name: "notice",
  usage: "notice <emit|get> …",
  summary: "post a notice, or read one back by id",
  page: noticeHelp,
  actions: ["emit", "get"],
  options: [
    ["--text <text>", "the body: inline, `-` for stdin, `@path` for a file"],
    ["--title <text>", "the line above the body"],
    ["--channel <group|channel-id>", "where it lands"],
    ["--thread <ts>", "the thread to answer, when there is one"],
  ],
  run: noticeCommand,
};