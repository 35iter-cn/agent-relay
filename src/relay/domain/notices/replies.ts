// The only place relay writes its own words. A message is `{code}:{localIso} {body}`;
// the code says what kind of event it was, the time names this occurrence, and the
// body is one short sentence. Reasons and next steps live in logs and the CLI.
import { localIso } from "../../../shared/time.ts";

export const MESSAGES = {
  E1001: () => "Setup is incomplete",
  E1002: () => "No round to stop",
  E1003: () => "Round was withdrawn",
  E2001: () => "It never started",
  E2002: () => "Dropped out midway",
  E3001: () => "No answer produced",
  E3002: () => "Cannot answer here",
  E3003: () => "Quota is exhausted",
  E4001: () => "Content undelivered",
  E4002: () => "No thread to reply",
  E4003: () => "Nothing to resume",
  E5001: () => "Turn was aborted",
  E5002: () => "Loop round aborted",
  N1001: () => "Relay started",
  N1002: () => "Relay restarted",
  N1003: () => "Relay upgraded",
  N2001: () => "Loop paused",
  N2002: () => "Loop hit rate limit",
  N3001: () => "The turn is stuck",
  N3002: () => "Round running long",
  N4001: () => "Queue backed up",
  N5001: () => "Handoff unsupported",
  N9000: () => "External notice",
  E6001: () => "Restart failed",
};

// `title` is the external sender's short sentence (N9000); the table's body is the
// fallback when there is none.
export function messageText(code: string, at: number, { title }: { title?: string } = {}) {
  const body = MESSAGES[code as keyof typeof MESSAGES];
  if (!body) throw new Error(`unknown code ${code}`);
  return `${code}:${localIso(at)} ${title ?? body()}`;
}

export const replyText = messageText;
export const noticeText = messageText;
