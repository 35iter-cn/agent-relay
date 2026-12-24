const QUIET_WORD = "NOOP";
const QUIET_DECORATION = /[`*_~]/g;

export function isAnswerSegment(reason: string | null | undefined, text: unknown): boolean {
  if (reason !== "stop" && reason !== "length") return false;
  return String(text ?? "").trim().length > 0;
}

export function isQuietBody(text: unknown): boolean {
  const body = String(text ?? "");
  if (!body.trim()) return true;
  return isQuietAnswer(body);
}

// The quiet word is a loop-round rule only: one message that is exactly this word,
// whitespace and markdown decoration aside, is quiet in full; the word anywhere else
// in a body is text. Conversation-category replies are never filtered on it. A blank
// body is not "quiet" here; isQuietBody's blank check drops empty rounds.
export function isQuietAnswer(text: unknown): boolean {
  const body = String(text ?? "").trim();
  if (!body) return false;
  return body.replace(QUIET_DECORATION, "").trim().toUpperCase() === QUIET_WORD;
}

