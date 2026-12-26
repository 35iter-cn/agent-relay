import { ioOf, refuse } from "../io.ts";
import { parseCommand } from "../engine.ts";
import { renderHelp } from "../help.ts";
import { sendCommand } from "../plumbing.ts";
import type { Log, RelayConfig } from "../../../application/contracts/config.ts";
import type { CommandDeps, CommandDescriptor, ParsedCommand } from "../types.ts";

const CONVERSATION_ACTIONS = new Set(["reload", "status"]);

const CONVERSATION_VERBS = [
  {
    verb: "reload",
    usage: "conversation reload",
    detail: [
      "drop this conversation's context: the next message starts a cold session",
      "the turn asking for it is left alone; the switch lands at the start of the next one",
      "the reply names the session it dropped, so a null means this conversation was already cold",
      "the soul stays bound: a reload clears the context, not the identity",
      "a scheduled or loop round does not spend it — the flag waits for the next ordinary message",
      "an idle conversation reloads by itself: 30 minutes after the previous turn ended, the next ordinary message starts cold",
      "only the human's own turn may ask: outside a turn is refused not-in-turn, a bot's turn human-only",
    ],
  },
  {
    verb: "status",
    usage: "conversation status",
    detail: [
      "print this conversation as JSON: its id, the harness session id, whether a reload is pending, and the soul",
      "read-only; a null session id means the next message starts cold anyway",
    ],
  },
];

const CONVERSATION_SECTIONS = [
  {
    heading: "what a reload is",
    lines: [
      "the conversation is the (thread, bot) pair; only the one asking is reloaded",
      "the daemon is not restarted: code and config changes still need `agent-relay restart`",
      "an empty context is not an amnesiac daemon — the thread, its root and the binding all stay",
    ],
  },
  { heading: "exit", lines: ["0 done | 1 daemon not running | 3 refused:<reason>"] },
];

const CONVERSATION_SUMMARY = [
  "this conversation's own context: reload it, or read what it is holding",
  "`reload` takes effect on the next message, never on the one asking",
];

function conversationHelp() {
  return renderHelp({
    title: "agent-relay conversation — this conversation's context",
    summary: CONVERSATION_SUMMARY,
    verbs: CONVERSATION_VERBS,
    sections: CONVERSATION_SECTIONS,
  });
}

export async function handleConversationCommand(
  rest: string[],
  config: RelayConfig,
  log: Log,
  deps: CommandDeps = {},
) {
  const parsed = parseCommand(conversationDescriptor, rest, deps);
  if (!parsed) return;
  return conversationCommand(parsed, config, log, deps);
}

/**
 * `conversation reload` / `conversation status`. They act on exactly one session, so there is no
 * terminal mode here: without a session there is nothing to reload and no row to read. Who may reload is verified again on the daemon side
 * (whether this round is human-triggered); the CLI's latch only proves "it carries some round's id".
 */
async function conversationCommand(
  { verb }: ParsedCommand,
  config: RelayConfig,
  _log: Log,
  deps: CommandDeps = {},
) {
  const io = ioOf(deps);
  const reject = (reason: string) => refuse(reason, { io });
  const dispatch = deps.sendCommand ?? sendCommand;
  const env = deps.env ?? process.env;
  if (!verb) return reject("action-required");
  if (!CONVERSATION_ACTIONS.has(verb)) return reject("unknown-verb");
  const conversationId = Number(env.AGENT_RELAY_CONVERSATION_ID);
  if (!Number.isFinite(conversationId) || conversationId <= 0) return reject("not-in-turn");
  const sent = await dispatch(config, {
    op: verb === "reload" ? "conversation-reload" : "conversation-status",
    conversationId,
  });
  const payload = sent?.result ?? null;
  if (payload?.refused) return reject(payload.refused);
  if (!sent?.delivered) {
    io.stdout.write("pending\n");
    io.setExitCode(1);
    return;
  }
  const conversation = payload?.conversation ?? conversationId;
  if (verb === "reload") {
    io.stdout.write(
      `${JSON.stringify({ ok: true, conversation, session: payload?.session ?? null, takesEffect: payload?.takesEffect ?? "next-message" })}\n`,
    );
    return;
  }
  io.stdout.write(
    `${JSON.stringify({
      ok: true,
      conversation,
      agent_session_id: payload?.agent_session_id ?? null,
      reset_pending: Boolean(payload?.reset_pending),
      soul: payload?.soul ?? null,
    })}\n`,
  );
}

export const conversationDescriptor: CommandDescriptor = {
  name: "conversation",
  usage: "conversation <action> …",
  summary: "this conversation's context: reload it, or read what it holds",
  page: conversationHelp,
  actions: ["reload", "status"],
  options: [],
  run: conversationCommand,
};
