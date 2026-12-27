import type { Notice } from "../../domain/notices/types.ts";
import { messageText } from "../../domain/replies.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { Thread } from "../../domain/threads/entity.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type { JobRecord, JobStore, SeenStore, TurnInbound } from "../contracts/runtime.ts";
import type { ConversationStore } from "../contracts/runtime.ts";
import type { UnitOfWork } from "../contracts/unit-of-work.ts";
import type { Log } from "../contracts/config.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";

export interface TurnAdmissionDeps {
  jobs: JobStore;
  convs: ConversationStore;
  seen: SeenStore;
  unitOfWork: UnitOfWork;
  isoNow: () => string;
  now: () => number;
  backlogLimit: number;
  notices: NoticePort;
  log: Log;
  appendLog: (record: Record<string, unknown>) => void;
  pruneSeen: () => void;
}

export class TurnAdmission {
  private backlogNotified = false;

  constructor(private readonly deps: TurnAdmissionDeps) {}

  guardBacklog = (job: JobRecord): boolean => {
    const pending = this.deps.jobs.queuedCount();
    if (pending < this.deps.backlogLimit) {
      this.backlogNotified = false;
      return false;
    }
    this.deps.appendLog({
      event: "queue-backlog",
      job: job.id,
      key: job.key,
      backlog: pending,
    });
    if (!this.backlogNotified) {
      this.backlogNotified = true;
      const at = this.deps.now();
      void this.deps.notices
        .emit({ head: messageText("N4001", at), group: SYSTEM_GROUP, at })
        .catch((error) => this.deps.log("warn", "queue-backlog-notice", errorMessage(error)));
    }
    return true;
  };

  acceptJob = (
    inbound: TurnInbound,
    { notice = null }: { notice?: Notice | null } = {},
    overrides: Record<string, unknown> = {},
  ): JobRecord => {
    const job = this.deps.unitOfWork.run(() => {
      const created = this.deps.jobs.build(inbound, this.deps.isoNow, overrides);
      const added = this.deps.jobs.add(created);
      const entry = this.deps.convs.get(added.key) ??
        this.deps.convs.ensure(added.key, {
          session: added.session,
          rootText: added.inbound.rootText,
        }) ?? { key: added.key, session: added.session ?? added.key };
      new Thread(entry).touch({
        at: added.createdAt,
        rootText: entry.rootText || added.inbound.rootText,
      });
      if (notice) new Thread(entry).setNoticeId(notice.id);
      this.deps.convs.save(entry);
      this.deps.pruneSeen();
      return added;
    });
    this.deps.appendLog({
      event: "accepted",
      job: job.id,
      key: job.key,
      session: job.session,
      notice: notice?.id ?? null,
    });
    return job;
  };
}
