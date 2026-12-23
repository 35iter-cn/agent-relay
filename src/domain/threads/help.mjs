import { renderHelp } from "../../cli/help.mjs";

export const THREAD_VERBS = [
  {
    verb: "read",
    usage: "thread read [--channel <id>] [--thread <ts>] [--bot <id>] [--through <ts>] [--all]",
    detail: [
      "the incremental read of one Slack thread: JSON out, every message in the window, including the bot itself",
      "each message carries id (ts), username, user_id and user_type; members is the channel roster and members_more says another page exists",
      "channel, thread and bot default to AGENT_RELAY_CHANNEL / AGENT_RELAY_THREAD / AGENT_RELAY_BOT",
      "--through <ts> stops at that message, inclusive: a wake reads the trigger and everything before it",
      "--all ignores this bot's cursor and returns the whole cached thread — a fresh session rebuilding its context uses it; the cursor still advances",
    ],
    example: "agent-relay thread read --channel C0123 --thread 1794634082.877169 --through 1794634082.877169",
  },
];

const SECTIONS = [
  {
    heading: "outside a wake",
    lines: [
      "a loop or a notice has no thread to read: the answer is the same JSON shape with an `unreadable` reason",
      "no-thread-in-env, need-bot, no-bot-token <id>",
    ],
  },
  { heading: "exit", lines: ["0 printed (readable or not) | 3 refused:<reason>"] },
];

const SUMMARY = ["read one thread's messages, from the cursors the session already has", "defaults come from the environment this round runs in"];

export function threadHelp() {
  return renderHelp({ title: "agent-relay thread — the conversation this round belongs to", summary: SUMMARY, verbs: THREAD_VERBS, sections: SECTIONS });
}
