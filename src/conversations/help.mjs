import { renderHelp } from "../help.mjs";

export const CONVERSATION_VERBS = [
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

const SECTIONS = [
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

const SUMMARY = [
  "this conversation's own context: reload it, or read what it is holding",
  "`reload` takes effect on the next message, never on the one asking",
];

export function conversationHelp() {
  return renderHelp({ title: "agent-relay conversation — this conversation's context", summary: SUMMARY, verbs: CONVERSATION_VERBS, sections: SECTIONS });
}
