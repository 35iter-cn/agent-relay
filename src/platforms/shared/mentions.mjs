/**
 * Slack addresses in an outbound body.
 *
 * Agents see every other participant as `name:id` — that is what `thread read`
 * prints — so that is the form they write: `@pi:U123`. Slack only routes and
 * highlights `<@U123>`, so the send path rewrites the label into the tag.
 * A bare `@pi` stays plain text on purpose: it is not an address and must not
 * become one by accident.
 *
 * Code is left alone — fenced blocks and inline spans alike. Slack renders a
 * mention inside a code span as the literal `<@U…>`, and the router reads the
 * raw text, so expanding one would produce a tag nobody can see while still
 * waking the bot it names. Code means "quoted", not "addressed".
 */

const FENCE = /^\s*(```|~~~)/;
/** `@name:U123` — the `name:id` label, anywhere in prose. Names may contain spaces. */
const NAMED = /@([^\n@:]{1,40}?):([UWB][A-Z0-9]{6,})/g;
/** An inline code span: one or more backticks, then text that does not hold that run again. */
const CODE_SPAN = /(`+)[^`]*?\1/g;

function expandProse(segment) {
  return segment.replace(NAMED, (_all, _name, id) => `<@${id}>`);
}

/** Expand the prose around inline code, leaving every code span byte for byte. */
function expandLine(line) {
  let out = "";
  let last = 0;
  for (const span of line.matchAll(CODE_SPAN)) {
    out += expandProse(line.slice(last, span.index));
    out += span[0];
    last = span.index + span[0].length;
  }
  return out + expandProse(line.slice(last));
}

/** Rewrite `@name:id` into the `<@id>` tag Slack routes on; code stays byte for byte. */
export function expandAddressMentions(text) {
  const out = [];
  let fenced = false;
  for (const line of String(text ?? "").split("\n")) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      out.push(line);
      continue;
    }
    out.push(fenced ? line : expandLine(line));
  }
  return out.join("\n");
}
