/**
 * Slack addresses in an outbound body.
 *
 * Agents see every other participant as `name:id` — that is what `thread read`
 * prints — so that is the form they write: `@pi:U123`. Slack only routes and
 * highlights `<@U123>`, so the send path rewrites the label into the tag.
 * A bare `@pi` stays plain text on purpose: it is not an address and must not
 * become one by accident.
 *
 * Fenced code is left alone. An example must not notify anyone, and the router
 * reads the raw text, so expanding a sample would wake the bot it names.
 */

const FENCE = /^\s*(```|~~~)/;
/** `@name:U123` — the `name:id` label, anywhere in prose. Names may contain spaces. */
const NAMED = /@([^\n@:]{1,40}?):([UWB][A-Z0-9]{6,})/g;

function lines(text) {
  return String(text ?? "").split("\n");
}

/** Rewrite `@name:id` into the `<@id>` tag Slack routes on; code stays byte for byte. */
export function expandAddressMentions(text) {
  const out = [];
  let fenced = false;
  for (const line of lines(text)) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      out.push(line);
      continue;
    }
    out.push(fenced ? line : line.replace(NAMED, (_all, _name, id) => `<@${id}>`));
  }
  return out.join("\n");
}
