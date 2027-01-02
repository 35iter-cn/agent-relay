export const INTERACTION_REQUEST = "interaction_request";

export function workerKindFromBin(bin: unknown): string {
  const name =
    String(bin ?? "")
      .split(/[/\\]/)
      .pop() ?? "";
  if (name === "opencode" || name.startsWith("opencode")) return "opencode";
  if (name === "omp" || name.startsWith("omp")) return "omp";
  if (name === "codex" || name.startsWith("codex")) return "codex";
  if (name === "grok" || name.startsWith("grok")) return "grok";
  if (name === "claude" || name.startsWith("claude")) return "claude";
  return "pi";
}
