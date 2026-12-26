import {
  SOUL_MAX_BYTES,
  validateSoulContent,
  validateSoulName,
} from "../../../domain/souls/model.ts";
import { ioOf, refuse } from "../io.ts";
import { parseCommand } from "../engine.ts";
import { renderHelp } from "../help.ts";
import { readNoticeText, readStdinText, reportSent, sendCommand } from "../plumbing.ts";
import type { Log, RelayConfig } from "../../../application/contracts/config.ts";
import type { CommandDeps, ParsedCommand } from "../types.ts";

const SOUL_ACTIONS = new Set(["set", "list", "show", "delete", "load", "unload"]);

const SOUL_VERBS = [
  {
    verb: "list",
    usage: "soul list",
    detail: [
      "every soul in the library, one per line: name, size, when it was last edited",
      "the one the current conversation is using is marked active",
    ],
  },
  {
    verb: "show",
    usage: "soul show <name>",
    detail: [
      "print one soul as JSON: name and the whole content",
      "read-only; works outside a turn",
    ],
  },
  {
    verb: "set",
    usage: "soul set --name <n> --content <text|@file|->",
    detail: [
      "create or replace one soul; the name is the address, so a known name is an update",
      "content is at most 4 KiB, and must not contain a <soul> or </soul> tag",
      "only a human-triggered turn or a terminal (stdin is a TTY) may write; a bot-triggered turn is refused human-only",
      "editing a soul a conversation is using makes that conversation start a fresh session on its next turn",
    ],
  },
  {
    verb: "delete",
    usage: "soul delete <name>",
    detail: [
      "remove one soul",
      "a soul another conversation is using is refused soul-in-use: unload it first",
    ],
  },
  {
    verb: "load",
    usage: "soul load <name>",
    detail: [
      "bind this soul to the current (thread, bot) conversation and print its content so this turn can use it",
      "the real switch is the next turn: the session is replaced and the first prompt carries the soul once",
      "loading the soul already active is a no-op; a fresh session with nothing else to change is `conversation reload`",
      "outside a relay turn there is no conversation to bind: refused not-in-turn",
    ],
  },
  {
    verb: "unload",
    usage: "soul unload",
    detail: [
      "unbind the current conversation; the next turn starts a fresh session with no soul",
      "no active soul is refused no-soul, and the next turn is left exactly as it was",
    ],
  },
];

const SOUL_SECTIONS = [
  {
    heading: "what a soul is",
    lines: [
      "tone data, not instructions: it decides voice, stance and how you address people",
      "tool policy, safety and delivery rules still come from the rest of the prompt",
      "the library is global across bots; the binding is per (thread, bot) conversation",
    ],
  },
  { heading: "exit", lines: ["0 done | 1 daemon not running | 3 refused:<reason>"] },
];

const SOUL_SUMMARY = [
  "identities by name: list, show, set, delete, load, unload",
  "`load` speaks for the current conversation; the switch lands on its next turn",
];

function soulHelp() {
  return renderHelp({
    title: "agent-relay soul — identities the agent can put on",
    summary: SOUL_SUMMARY,
    verbs: SOUL_VERBS,
    sections: SOUL_SECTIONS,
  });
}

/** The three forms of `--content` match notice's `--text`; stdin is read only up to the limit and stops. */
async function readSoulContent(
  value: unknown,
  stdin: AsyncIterable<unknown>,
): Promise<{ text: string; error?: undefined } | { error: string; text?: undefined }> {
  if (typeof value === "string" && value === "-") {
    const { text, overflow } = await readStdinText(SOUL_MAX_BYTES + 1, stdin);
    return overflow ? { error: "content-too-long" } : { text: text.trim() };
  }
  return readNoticeText(value, { stdin });
}

export async function handleSoulCommand(
  rest: string[],
  config: RelayConfig,
  log: Log,
  deps: CommandDeps = {},
) {
  const parsed = parseCommand(soulDescriptor, rest, deps);
  if (!parsed) return;
  return soulCommand(parsed, config, log, deps);
}

async function soulCommand(
  { verb, positional, flags }: ParsedCommand,
  config: RelayConfig,
  _log: Log,
  deps: CommandDeps = {},
) {
  const io = ioOf(deps);
  const reject = (reason: string) => refuse(reason, { io });
  const dispatch = deps.sendCommand ?? sendCommand;
  const env = deps.env ?? process.env;
  const stdin = deps.stdin ?? process.stdin;
  if (!verb) return reject("action-required");
  if (!SOUL_ACTIONS.has(verb)) return reject("unknown-verb");
  const conversationId = Number(env.AGENT_RELAY_CONVERSATION_ID);
  const hasConversation = Number.isFinite(conversationId) && conversationId > 0;
  const inRound = Number.isFinite(Number(env.AGENT_RELAY_LOOP_ROUND_ID));
  const name = String(verb === "set" ? (flags.name ?? "") : (positional[0] ?? "")).trim();
  const wantsWrite = verb === "set" || verb === "delete";
  if (wantsWrite) {
    // the write-operation latch: in a round, look at who triggered this round; in the terminal, look at whether stdin is a TTY.
    // no TTY and no round identity (e.g. a child process of `env -u …`) is treated as a bot across the board; a loop round
    // has no session, so there is no "human-triggered round" either.
    if (inRound) return reject("human-only");
    if (!hasConversation && !stdin.isTTY) return reject("human-only");
    const invalid = validateSoulName(name);
    if (invalid) return reject(invalid);
  }
  if (verb === "set") {
    const { text, error } = await readSoulContent(flags.content, stdin);
    if (error) return reject(error);
    const invalid = validateSoulContent(text);
    if (invalid) return reject(invalid);
    const sent = await dispatch(config, {
      op: "soul-set",
      name,
      content: text,
      conversationId: hasConversation ? conversationId : null,
      terminal: !hasConversation,
    });
    return reportSent(sent, "saved", io);
  }
  if (verb === "list") {
    const sent = await dispatch(config, {
      op: "soul-list",
      conversationId: hasConversation ? conversationId : null,
    });
    const payload = sent?.result ?? null;
    if (payload?.refused) return reject(payload.refused);
    if (!sent?.delivered) {
      io.stdout.write("pending\n");
      io.setExitCode(1);
      return;
    }
    const lines = (payload?.rows ?? []).map((raw) => {
      const row = raw as { name?: unknown; bytes?: unknown; edited?: unknown; active?: unknown };
      return `${String(row.name ?? "")}\t${String(row.bytes ?? "")}B\t${String(row.edited ?? "")}\t${row.active ? "active" : "-"}`;
    });
    io.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
    return;
  }
  if (verb === "show") {
    if (!name) return reject("name-required");
    const sent = await dispatch(config, { op: "soul-show", name });
    const payload = sent?.result ?? null;
    if (payload?.refused) return reject(payload.refused);
    if (!sent?.delivered) {
      io.stdout.write("pending\n");
      io.setExitCode(1);
      return;
    }
    io.stdout.write(
      `${JSON.stringify({ ok: true, name: payload?.name ?? name, content: payload?.content ?? "" })}\n`,
    );
    return;
  }
  if (verb === "delete") {
    const sent = await dispatch(config, {
      op: "soul-delete",
      name,
      conversationId: hasConversation ? conversationId : null,
      terminal: !hasConversation,
    });
    return reportSent(sent, "deleted", io);
  }
  // load / unload only make sense for the current session: without a session there is no address to bind.
  if (!hasConversation || inRound) return reject("not-in-turn");
  if (verb === "load") {
    if (!name) return reject("name-required");
    const sent = await dispatch(config, { op: "soul-load", name, conversationId });
    const payload = sent?.result ?? null;
    if (payload?.refused) return reject(payload.refused);
    if (!sent?.delivered) {
      io.stdout.write("pending\n");
      io.setExitCode(1);
      return;
    }
    io.stdout.write(
      `${JSON.stringify({ ok: true, name: payload?.name ?? name, content: payload?.content ?? "", active: true, reset: Boolean(payload?.reset) })}\n`,
    );
    return;
  }
  const sent = await dispatch(config, { op: "soul-unload", conversationId });
  return reportSent(sent, "unloaded", io);
}

export const soulDescriptor: import("../types.ts").CommandDescriptor = {
  name: "soul",
  usage: "soul <action> …",
  summary: "identities by name: list, show, set, delete, load, unload",
  page: soulHelp,
  actions: ["set", "list", "show", "delete", "load", "unload"],
  options: [
    ["--name <n>", "the soul's address, unique among souls"],
    ["--content <text>", "the body: inline, `-` for stdin, `@path` for a file"],
  ],
  run: soulCommand,
};
