import { renderHelp } from "../../cli/help.mjs";

export const SOUL_VERBS = [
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
    detail: ["print one soul as JSON: name and the whole content", "read-only; works outside a turn"],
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
    detail: ["remove one soul", "a soul any conversation is using is refused soul-in-use: unload it first"],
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

const SECTIONS = [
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

const SUMMARY = ["identities by name: list, show, set, delete, load, unload", "`load` speaks for the current conversation; the switch lands on its next turn"];

export function soulHelp() {
  return renderHelp({ title: "agent-relay soul — identities the agent can put on", summary: SUMMARY, verbs: SOUL_VERBS, sections: SECTIONS });
}
