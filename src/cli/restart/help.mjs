import { renderHelp } from "../help.mjs";

export const RESTART_VERBS = [
  {
    verb: "restart",
    usage: "restart [--wait <dur>|0] [--reason <text>] [--no-trigger]",
    detail: [
      "every platform, no flag needed: one request per daemon",
      "returns as soon as the request is queued; the waiting happens in the daemon",
      "a daemon restarts once it has nothing queued or running, plus a settle window",
      "<dur> is a number and a unit: 90s, 30m, 1.5h, 1d; 0 waits with no deadline; default 0",
      "a second request replaces the first: one slot, seq grows, a positive deadline restarts",
      "the new instance posts N1002 to the system group when the requested restart finishes",
      "refuses no-supervisor: without a trigger the daemon exits 75 and nothing comes back",
      "--no-trigger sends the request anyway, for a process something else supervises",
    ],
    example: "restart --wait 30m --reason \"after the release build\"",
  },
  { verb: "status", usage: "restart status", detail: ["the slot the running daemon holds: request, waited, deadline or finished rounds", "asks the daemon; with no daemon it says so instead of reporting an old slot"] },
  { verb: "cancel", usage: "restart cancel", detail: ["drops a pending request on every platform; one already stopping is refused"] },
];

const SECTIONS = [
  {
    heading: "limits",
    lines: [
      "one restart slot per platform; there is no queue to drain",
      "default wait is 0 (no deadline); a positive --wait expires if the platform never idles",
      "without a deadline the slot ends when idle, a newer request replaces it, or someone cancels",
    ],
  },
  { heading: "exit", lines: ["0 queued on every platform | 1 no daemon was running: the service was started, or there is nothing to start | 3 a platform refused, or no-supervisor"] },
];

const SUMMARY = [
  "restart the whole relay with one call: each daemon waits for its own rounds to finish",
  "the daemon decides when it is idle; the new instance posts N1002 on success",
  "no platform flag, no second entry point",
];

export function restartHelp() {
  return renderHelp({ title: "agent-relay restart — a restart that waits for the rounds", summary: SUMMARY, verbs: RESTART_VERBS, sections: SECTIONS });
}
