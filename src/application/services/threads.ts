import { Thread } from "../../domain/threads/entity.ts";
import type { ConversationRecord } from "../../domain/threads/types.ts";
import type { ConversationStore, JobRecord } from "../contracts/runtime.ts";
import type { UnitOfWork } from "../contracts/unit-of-work.ts";

export interface ThreadServiceDeps {
  convs: ConversationStore;
  unitOfWork: UnitOfWork;
}

export class ThreadService {
  constructor(private readonly deps: ThreadServiceDeps) {}

  ensureForJob(job: JobRecord): ConversationRecord {
    const existing = this.deps.convs.get(job.key);
    const entry = existing ??
      this.deps.convs.ensure(job.key, {
        session: job.session,
        rootText: job.inbound.rootText,
      }) ?? {
        key: job.key,
        session: job.session ?? job.key,
      };
    return new Thread(entry).touch({
      at: job.createdAt,
      rootText: entry.rootText || job.inbound.rootText,
    }) as ConversationRecord;
  }

  start(job: JobRecord): ConversationRecord {
    const entry = this.ensureForJob(job);
    new Thread(entry).setActiveJob(job.id, job.inbound.channel ?? entry.channel ?? null);
    this.deps.convs.save(entry);
    return entry;
  }

  clearActive(entry: ConversationRecord | null | undefined, jobId: string): void {
    if (!entry) return;
    const latest = this.deps.convs.get(entry.key) ?? entry;
    if (latest.activeJob !== jobId) return;
    new Thread(latest).setActiveJob(null);
    this.deps.convs.save(latest);
  }

  save(entry: ConversationRecord): void {
    this.deps.convs.save(entry);
  }
}
