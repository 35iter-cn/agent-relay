import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TranscriptPointer {
  path: string;
  more: number;
}

const LAYOUTS: Record<string, { roots: string[]; match: (name: string, id: string) => boolean }> = {
  omp: {
    roots: [".omp/agent/sessions"],
    match: (name, id) => name.endsWith(`_${id}.jsonl`),
  },
  pi: {
    roots: [".pi/agent/sessions"],
    match: (name, id) => name.endsWith(`_${id}.jsonl`),
  },
  claude: {
    roots: [".claude/projects"],
    match: (name, id) => name === `${id}.jsonl`,
  },
};

/** Resolves a transcript pointer per each runtime's real layout — the newest hit plus how many others sit
 * beside it. Nothing matched yields null and the caller degrades quietly; the kernel points, never parses. */
export function locateTranscript({
  agent,
  sessionId,
  home,
}: {
  agent?: string | null;
  sessionId?: string | null;
  home?: string;
}): TranscriptPointer | null {
  const id = String(sessionId ?? "");
  if (!id) return null;
  const root = home ?? (process.env.HOME || homedir());
  const family =
    String(agent ?? "")
      .split("/")
      .pop() ?? "";
  // A configured agent is a command name; the runtime's family is its first word ("claude-agent-acp").
  const runtime = LAYOUTS[family] ? family : (family.split("-")[0] ?? "");
  if (runtime === "opencode") {
    const dbPath = join(root, ".local/share/opencode/opencode.db");
    return existsSync(dbPath) ? { path: dbPath, more: 0 } : null;
  }
  const layout = LAYOUTS[runtime];
  if (!layout) return null;
  const hits: Array<{ path: string; mtimeMs: number }> = [];
  for (const rel of layout.roots) {
    const base = join(root, rel);
    let projects: string[] = [];
    try {
      projects = readdirSync(base);
    } catch {
      continue;
    }
    for (const project of projects) {
      const dir = join(base, project);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!layout.match(name, id)) continue;
        const full = join(dir, name);
        try {
          hits.push({ path: full, mtimeMs: statSync(full).mtimeMs });
        } catch {}
      }
    }
  }
  if (!hits.length) return null;
  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { path: hits[0].path, more: hits.length - 1 };
}
