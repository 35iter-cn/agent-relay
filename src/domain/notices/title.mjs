// A notice head is the relay's own line: `{code}:{localIso} {body}`. The payload the
// sender attached sits on the line below it.
export function withHead(head, text) {
  const label = String(head ?? "").trim();
  const body = String(text ?? "").trim();
  return body ? `${label}\n${body}` : label;
}
