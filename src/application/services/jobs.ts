import { Job } from "../../domain/jobs/entity.ts";
import type { JobInboundInput } from "../../domain/jobs/types.ts";
import type { JobRecord, JobStore } from "../contracts/runtime.ts";
import type { UnitOfWork } from "../contracts/unit-of-work.ts";

export interface JobServiceDeps {
  isoNow: () => string;
  jobs: JobStore;
  unitOfWork: UnitOfWork;
}

export class JobService {
  constructor(private readonly deps: JobServiceDeps) {}

  accept(inbound: JobInboundInput & { key?: string }, overrides: Record<string, unknown> = {}) {
    return this.deps.unitOfWork.run(() => {
      const created = this.deps.jobs.build(inbound, this.deps.isoNow, overrides);
      return this.deps.jobs.add(created);
    });
  }

  start(job: JobRecord, instanceId: string, startedAt: number): JobRecord {
    new Job(job).start({ instanceId, startedAt, at: this.deps.isoNow() });
    this.deps.jobs.save(job);
    return job;
  }

  fail(job: JobRecord, error: string, code?: string): JobRecord {
    new Job(job).fail({ error, code, at: this.deps.isoNow() });
    this.deps.jobs.save(job);
    return job;
  }

  cancel(job: JobRecord, error = "cancelled"): JobRecord {
    new Job(job).cancel({ error, at: this.deps.isoNow() });
    this.deps.jobs.save(job);
    return job;
  }

  finish(job: JobRecord, answer?: string | null): JobRecord {
    new Job(job).markDelivered({ at: this.deps.isoNow(), answer });
    this.deps.jobs.save(job);
    return job;
  }

  save(job: JobRecord): JobRecord {
    this.deps.jobs.save(job);
    return job;
  }
}
