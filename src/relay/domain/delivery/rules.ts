const QUIET_WORD = "NOOP";
const QUIET_DECORATION = /[`*_~]/g;

export function isQuietBody(text: unknown): boolean {
  const body = String(text ?? "");
  if (!body.trim()) return true;
  return isQuietAnswer(body);
}

export function isQuietAnswer(text: unknown): boolean {
  const lines = String(text ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].replace(QUIET_DECORATION, "").trim();
    if (!line) continue;
    return line.toUpperCase() === QUIET_WORD;
  }
  return false;
}
