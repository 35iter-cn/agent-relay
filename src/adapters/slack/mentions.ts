/**
 * Mentions in an outbound Slack body.
 *
 * The only dialect is Slack's native `<@U123>` (optionally `<@U123|label>`).
 * There is no `@name:id` rewrite any more: one dialect, so the model cannot mix
 * two spellings.
 *
 * A mention inside a code span is literal to Slack, so a span whose *entire*
 * content is a mention loses its backticks; a span with anything else around the
 * mention stays byte for byte. Fenced blocks are never touched.
 */
const FENCE = /^\s*(```|~~~)/;
const SPAN = /(`+)(\s*<@[UWB][A-Z0-9]{6,}(?:\|[^>]*)?>\s*)\1/g;

export function unquoteMentions(text: unknown): string {
  const out: string[] = [];
  let fenced = false;
  for (const line of String(text ?? "").split("\n")) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      out.push(line);
      continue;
    }
    out.push(fenced ? line : line.replace(SPAN, (_all, _ticks, mention) => mention.trim()));
  }
  return out.join("\n");
}
