import { readFileSync, statSync } from "node:fs";
import { canonicalPromptPath, isLoopId } from "../../domain/loops/model.ts";

export const MAX_PROMPT_FILE_BYTES = 64 * 1024;

export function validatePromptFile(path: unknown): string | null {
  const file = String(path ?? "").trim();
  if (!file) return "empty-prompt-file";
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file);
  } catch {
    return "prompt-file-missing";
  }
  if (!stat.isFile()) return "prompt-file-not-file";
  if (stat.size > MAX_PROMPT_FILE_BYTES) return "prompt-file-too-large";
  try {
    if (!readFileSync(file, "utf8").trim()) return "empty-prompt";
  } catch {
    return "prompt-file-unreadable";
  }
  return null;
}

export function validateLoopPrompt({ id, configDir }: { id?: unknown; configDir?: unknown } = {}) {
  if (!isLoopId(id)) return "bad-loop-id";
  return validatePromptFile(canonicalPromptPath(configDir, id));
}

export function resolveLoopPrompt(file: string) {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { error: "prompt-unreadable" };
  }
  const text = raw.trim();
  if (!text) return { error: "empty-prompt" };
  if (Buffer.byteLength(text) > MAX_PROMPT_FILE_BYTES) return { error: "prompt-too-long" };
  return { text };
}
