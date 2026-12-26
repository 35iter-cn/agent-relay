import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLoopId } from "../../domain/loops/model.ts";
import type { PromptStore } from "../../application/contracts/prompt-store.ts";
import type { Log } from "../../application/contracts/config.ts";

export const MAX_PROMPT_FILE_BYTES = 64 * 1024;

export function loopDir(configDir: unknown, id: unknown): string {
  return join(String(configDir ?? ""), "prompts", "loops", String(id ?? ""));
}

export function canonicalPromptPath(configDir: unknown, id: unknown): string {
  return join(loopDir(configDir, id), "prompt.md");
}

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

export function createPromptStore({
  dir,
  userDir = null,
  log = () => {},
}: {
  dir: string;
  userDir?: string | null;
  log?: Log;
}): PromptStore {
  const cache = new Map<string, string>();
  return {
    read(name: string) {
      if (cache.has(name)) return cache.get(name) ?? "";
      let text = "";
      const bases = userDir ? [userDir, dir] : [dir];
      for (const base of bases) {
        try {
          const candidate = readFileSync(join(base, name), "utf8");
          if (!candidate.trim()) continue;
          text = candidate;
          break;
        } catch {}
      }
      if (!text) log("warn", "prompt", name, "missing in user and built-in prompts");
      cache.set(name, text);
      return text;
    },
  };
}

export function jobPromptPath(userPromptsDir: unknown, name: unknown): string {
  return joinPath(String(userPromptsDir ?? ""), "jobs", String(name ?? ""), "prompt.md");
}

export function promptFileExists(file: string): boolean {
  return existsSync(file);
}

export function readPromptText(file: string): string {
  return readFileSync(file, "utf8").trim();
}

export function writeJobPromptFile(
  userPromptsDir: unknown,
  name: unknown,
  prompt: unknown,
): string {
  const file = jobPromptPath(userPromptsDir, name);
  const dir = joinPath(String(userPromptsDir ?? ""), "jobs", String(name ?? ""));
  const temp = joinPath(dir, `.prompt.md.${process.pid}.tmp`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(temp, String(prompt ?? ""), { mode: 0o600 });
  renameSync(temp, file);
  return file;
}

function joinPath(...parts: string[]): string {
  return join(...parts);
}
