import type { AddressRepository } from "../contracts/persistence.ts";
import type {
  ConversationStore,
  JobRecord,
  JobStore,
  MapOps,
  WorkerRegistry,
} from "../contracts/runtime.ts";
import { isFinished } from "../../domain/jobs/model.ts";

const PROBE_TIMEOUT_MS = 2_000;

export class BusySupport {
  constructor(
    private readonly deps: {
      addresses: AddressRepository;
      convs: ConversationStore;
      isoNow: () => string;
      jobs: JobStore;
      mapGet: MapOps["mapGet"];
      workers: WorkerRegistry;
    },
  ) {}

  probe = async (key: string) => {
    const worker = this.deps.mapGet(this.deps.workers, key);
    if (!worker || worker.exited()) return { kind: "absent", pending: 0 };
    let snapshot = null;
    try {
      snapshot = await worker.state({ timeoutMs: PROBE_TIMEOUT_MS });
    } catch {
      snapshot = null;
    }
    if (!snapshot) return { kind: "stale", pending: 0 };
    if (snapshot.isStreaming) return { kind: "busy", pending: 0 };
    return { kind: "idle", pending: Number(snapshot.pendingMessageCount ?? 0) };
  };

  releaseWaiter = (key: string): boolean => {
    let touched = false;
    for (const job of this.deps.jobs.list()) {
      if (!job || job.waitFor !== "settled" || job.key !== key) continue;
      delete job.waitFor;
      job.updatedAt = this.deps.isoNow();
      this.deps.jobs.save(job);
      touched = true;
    }
    return touched;
  };

  keyIsBusy = (key: string, job: JobRecord | null = null): boolean => {
    const { addresses, convs, jobs } = this.deps;
    const excludeJobId = job ? Number(String(job.id ?? "").replace(/^job-/, "")) : null;
    const address = addresses.jobAddress(job, job?.key ?? key);
    if (address) return addresses.addressBusy(address, { excludeJobId });
    const activeId = convs.get(key)?.activeJob;
    if (!activeId) return false;
    const holder = jobs.get(activeId);
    if (!holder) return false;
    return !isFinished(holder) && holder.id !== job?.id;
  };
}
