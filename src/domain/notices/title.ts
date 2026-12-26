// A notice head is the relay's own line: `{code}:{localIso} {body}`. The payload the
// sender attached sits on the line below it.
export function withHead(head: unknown, text: unknown): string {
  const label = String(head ?? "").trim();
  const body = String(text ?? "").trim();
  return body ? `${label}\n${body}` : label;
}
