import { renderHelp } from "../../cli/help.mjs";

export const NOTICE_VERBS = [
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

const SECTIONS = [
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

const SUMMARY = ["one notice, posted where its group says, or read back by id", "emit posts; get reads what was posted"];

export function noticeHelp() {
  return renderHelp({ title: "agent-relay notice — a notice posted, or read back", summary: SUMMARY, verbs: NOTICE_VERBS, sections: SECTIONS });
}
