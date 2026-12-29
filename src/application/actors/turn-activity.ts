import { parseAt } from "../../domain/shared/time.ts";
import type { ConversationStore, JobRecord, ToolActivity } from "../contracts/runtime.ts";
import type { SessionFilePort } from "../contracts/session-files.ts";

export interface TurnActivityDeps {
  conversations: ConversationStore;
  files: SessionFilePort;
  transcriptFor: (key: string) => string | null;
}

export class TurnActivity {
  constructor(private readonly deps: TurnActivityDeps) {}

  sessionFileFor(key: string): string | null {
    const file = this.deps.conversations.get(key)?.harnessSessionFile ?? null;
    if (file) return file;
    return this.deps.transcriptFor(key) ?? null;
  }

  fallbackActivityAt(job: JobRecord, key: string): number {
    const file = this.sessionFileFor(key);
    if (file) {
      try {
        return this.deps.files.mtimeMs(file);
      } catch {}
    }
    return job.lease?.startedAt ?? parseAt(job.createdAt) ?? Number.NaN;
  }

  progress(job: JobRecord, key: string): { kind: string; at: number; tool: ToolActivity | null } {
    const activity = job.activity;
    if (activity && Number.isFinite(activity.at)) {
      return activity.open
        ? { kind: "tool", at: activity.at, tool: activity.open }
        : { kind: "entry", at: activity.at, tool: null };
    }
    const signal = this.deps.files.readSignal(this.sessionFileFor(key)!);
    if (signal.ok) {
      if (signal.open && Number.isFinite(signal.open.startedAt))
        return { kind: "tool", at: Number(signal.open.startedAt), tool: signal.open };
      if (Number.isFinite(signal.lastEntryAt))
        return { kind: "entry", at: Number(signal.lastEntryAt), tool: null };
    }
    return { kind: "fallback", at: this.fallbackActivityAt(job, key), tool: null };
  }
}
