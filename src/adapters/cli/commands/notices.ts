import { withHead } from "../../../domain/notices/title.ts";
import {
  looksLikeChannelId,
  noticeGroups,
  resolveNoticeTarget,
} from "../../slack/notice-target.ts";
import { messageText } from "../../../domain/replies.ts";
import { createPlatform } from "../../slack/platform.ts";
import { ioOf, refuse } from "../io.ts";
import { parseCommand } from "../engine.ts";
import { renderHelp } from "../help.ts";
import { readNoticeText, sendCommand } from "../plumbing.ts";
import { readNotice } from "../../persistence/notices.ts";
import type { Log, RelayConfig } from "../../../application/contracts/config.ts";
import type { PlatformAdapter } from "../../../application/contracts/messaging.ts";
import type { CliFlags, CommandDeps, ParsedCommand, SendCommandFn } from "../types.ts";
import { errorMessage } from "../../../domain/shared/errors.ts";
export { parseNoticeId, readNotice } from "../../persistence/notices.ts";

const NOTICE_VERBS = [
  {
    verb: "emit",
    usage:
      "notice emit --text <text>|-|@file [--title <text>] [--channel <group|channel-id>] [--thread <ts>]",
    detail: [
      "--text is the body: inline, `-` for stdin, `@path` for a file",
      "--channel takes a configured group name or a channel id; a bare --thread resolves to that thread's own channel",
      "--title is the line above the body, optional",
      "a notice is not a reply: nothing is delivered into a conversation unless a human answers it",
    ],
    example: 'agent-relay notice emit --text "mirror updated" --channel system',
  },
  {
    verb: "get",
    usage: "notice get <id>",
    detail: [
      "the body of one notice by its integer id (ntc-N still accepted)",
      "then its prompt when it has one",
    ],
    example: "agent-relay notice get 1",
  },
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

const NOTICE_SUMMARY = [
  "one notice, posted where its group says, or read back by id",
  "emit posts; get reads what was posted",
];

function noticeHelp() {
  return renderHelp({
    title: "agent-relay notice — a notice posted, or read back",
    summary: NOTICE_SUMMARY,
    verbs: NOTICE_VERBS,
    sections: NOTICE_SECTIONS,
  });
}

/** Flags `notice emit` accepts; every other name is refused, not silently ignored. */
const NOTICE_EMIT_FLAGS = new Set(["text", "title", "channel", "thread"]);

export function unknownNoticeFlag(
  flags: CliFlags,
  allowed: Set<string> = NOTICE_EMIT_FLAGS,
): string | null {
  return Object.keys(flags ?? {}).find((name) => !allowed.has(name)) ?? null;
}

export interface EmitNoticeOptions {
  title?: string;
  group?: string;
  channel?: string | null;
  thread?: string | null;
  code?: string;
  at?: number;
  log?: Log;
  adapter?: PlatformAdapter | null;
  dispatch?: SendCommandFn;
}

export interface EmitNoticeResult {
  delivered: boolean;
  refused?: string;
  messageId?: string | null;
  channel?: string | null;
}

export async function emitNotice(
  config: RelayConfig,
  text: string,
  {
    title = "",
    group = "",
    channel = null,
    thread = null,
    code = "N9000",
    at = Date.now(),
    log = () => {},
    adapter = null,
    dispatch = sendCommand,
  }: EmitNoticeOptions = {},
): Promise<EmitNoticeResult> {
  const head = messageText(code, at, title ? { title } : {});
  const sentAt = new Date(at).toISOString();
  const sent = await dispatch(config, {
    op: "emit",
    head,
    text,
    group,
    channel,
    thread,
    at: sentAt,
  }).catch((error) => {
    log("warn", "notice-command", errorMessage(error));
    return { delivered: false, result: null, file: "" };
  });
  // A refusal is the daemon saying it did not post: posting it here anyway would send
  // the notice the daemon just rejected.
  if (sent?.result?.refused) return { delivered: false, refused: sent.result.refused };
  if (sent?.result?.ok === false) return { delivered: false, refused: "failed" };
  if (sent?.delivered) return { delivered: true };
  // No daemon: resolve the target from config and the thread cache, then post it
  // directly. There is no state document to consult — the daemon owns that.
  const target = resolveNoticeTarget(config, {
    channel: channel || group || "",
    thread: thread ?? "",
    state: null,
  });
  if (target.refused) return { delivered: false, refused: target.refused };
  const poster = adapter ?? createPlatform({ config, log });
  const posted = await poster.postNotice(withHead(head, text), {
    group: target.group ?? "",
    channel: target.channel ?? null,
    thread,
  });
  return {
    delivered: false,
    messageId: posted?.messageId ?? null,
    channel: posted?.channel ?? null,
  };
}

export async function handleNoticeCommand(
  rest: string[],
  config: RelayConfig,
  log: Log,
  deps: CommandDeps = {},
) {
  const parsed = parseCommand(noticeDescriptor, rest, deps);
  if (!parsed) return;
  return noticeCommand(parsed, config, log, deps);
}

async function noticeCommand(
  { verb, positional, flags }: ParsedCommand,
  config: RelayConfig,
  log: Log,
  deps: CommandDeps = {},
) {
  const io = ioOf(deps);
  const reject = (reason: string) => refuse(reason, { io });
  if (verb === "get") {
    const unknown = unknownNoticeFlag(flags, new Set());
    const id = positional[0] ?? "";
    if (unknown) return reject(`unknown-flag --${unknown}`);
    if (!id) return reject("notice-id-required");
    const stateDbFile =
      typeof config.stateDb === "function" ? config.stateDb() : (config.stateDb ?? null);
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
  if (channel && !noticeGroups(config)[channel] && !looksLikeChannelId(channel))
    return reject("bad-channel");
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

export const noticeDescriptor: import("../types.ts").CommandDescriptor = {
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
