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

// The quiet word is a loop-round rule only: a round whose last non-empty line is
// exactly this word, whitespace and markdown decoration aside, is quiet in full —
// prose above that line is dropped with it, because the worker wrote the word to
// mean it had nothing to report. The word anywhere else in a body is text.
// Conversation-category replies are never filtered on it. A blank body is not
// "quiet" here; isQuietBody's blank check drops empty rounds.
export function isQuietAnswer(text: unknown): boolean {
  const lines = String(text ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].replace(QUIET_DECORATION, "").trim();
    if (!line) continue;
    return line.toUpperCase() === QUIET_WORD;
  }
  return false;
}
