import type { AddressRepository } from "../contracts/persistence.ts";
import { Job } from "../../domain/jobs/entity.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import type {
  ConversationStore,
  JobRecord,
  JobStore,
  WorkerRegistry,
} from "../contracts/runtime.ts";
import type { MapOps } from "../../domain/shared/maps.ts";
import { isFinished } from "../../domain/jobs/model.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const PROBE_TIMEOUT_MS = 2_000;

export class BusySupport {
  constructor(
    private readonly deps: {
      adapter: PlatformAdapter;
      addresses: AddressRepository;
      convs: ConversationStore;
      isoNow: () => string;
      jobs: JobStore;
      log: Log;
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
      new Job(job).releaseWait({ at: this.deps.isoNow() });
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

  dropReceipts = async (job: JobRecord): Promise<void> => {
    const { jobs, adapter, log } = this.deps;
    const receipts = job.receipts ?? [];
    job.receipts = [];
    jobs.save(job);
    if (!receipts.length) return;
    for (const receipt of receipts) {
      try {
        await adapter.removeReceipt({
          messageId: receipt.messageId ?? null,
          channel: receipt.channel ?? job.inbound?.channel ?? null,
          botId: receipt.botId ?? job.inbound?.botId ?? null,
          key: job.key,
          receipt,
        });
      } catch (error) {
        log("warn", "receipt-remove", errorMessage(error));
      }
    }
  };
}
