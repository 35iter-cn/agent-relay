import type { PromptLibrary } from "../contracts/prompts.ts";
import type { AddressRepository, AttachmentPort } from "../contracts/persistence.ts";
import type {
  AcceptJobFn,
  ConversationStore,
  GuardBacklogFn,
  InterruptFn,
  JobRecord,
  JobStore,
  JobVoidCallback,
  SeenStore,
  TurnInbound,
  WorkerRegistry,
} from "../contracts/runtime.ts";
import type { MapOps } from "../../domain/shared/maps.ts";
import type { Notice } from "../../domain/notices/types.ts";
import type { JobKind } from "../../domain/jobs/types.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import { isFinished, kindOf } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const PROBE_TIMEOUT_MS = 2_000;

export interface TurnSteerDeps {
  acceptJob: AcceptJobFn;
  adapter: PlatformAdapter;
  addresses: AddressRepository;
  appendLog: (record: Record<string, unknown>) => void;
  attachments: AttachmentPort;
  convs: ConversationStore;
  drainInbox: () => void;
  guardBacklog: GuardBacklogFn;
  interrupt: InterruptFn;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  mapGet: MapOps["mapGet"];
  prompts: PromptLibrary;
  seen: SeenStore;
  startProgress: JobVoidCallback;
  workers: WorkerRegistry;
}

export class TurnSteer {
  constructor(private readonly deps: TurnSteerDeps) {}

  probe = async (key: string) => {
    const { mapGet, workers } = this.deps;
    const worker = mapGet(workers, key);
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
    const { jobs, isoNow } = this.deps;
    let touched = false;
    for (const job of jobs.list()) {
      if (!job || job.waitFor !== "settled" || job.key !== key) continue;
      new Job(job).releaseWait({ at: isoNow() });
      jobs.save(job);
      touched = true;
    }
    return touched;
  };

  allowsJoin = (inbound: TurnInbound): boolean => {
    const kind = kindOf({ kind: inbound.kind ?? "conversation" });
    return kind === "conversation" || kind === "wake";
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

  handleNoticeReply = async (inbound: TurnInbound, notice: Notice) => {
    const {
      adapter,
      appendLog,
      seen,
      acceptJob,
      guardBacklog,
      isoNow,
      jobs,
      startProgress,
      drainInbox,
    } = this.deps;
    const key = String(inbound.key ?? "") || `notice-${notice.id}`;
    const keyed: TurnInbound = {
      ...inbound,
      key,
      session: adapter.sessionFor(key),
      noticeId: notice.id,
      rootText: notice.text ?? inbound.text,
    };
    if (!(await this.replaceRunningTurn(keyed)) && (await this.deliveredAsSteer(keyed))) {
      appendLog({
        event: "notice-steer",
        job: seen.get(inbound.dedupeId) ?? null,
        key,
        notice: notice.id,
      });
      return "steered";
    }
    const job = acceptJob(keyed, { notice });
    if (guardBacklog(job)) {
      new Job(job).fail({ error: "queue-backlog", at: isoNow() });
      jobs.save(job);
      seen.delete(keyed.dedupeId);
      return "backlog";
    }
    startProgress(job);
    drainInbox();
    return "accepted";
  };

  steerTarget = async (inbound: TurnInbound) => {
    const { mapGet, workers, convs, jobs } = this.deps;
    if (!this.allowsJoin(inbound)) return null;
    const worker = mapGet(workers, inbound.key);
    if (!worker || worker.exited()) return null;
    const activeId = convs.get(inbound.key)?.activeJob;
    const active = activeId ? jobs.get(activeId) : null;
    if (!active || isFinished(active)) return null;
    const snapshot = await this.probe(inbound.key);
    return snapshot.kind === "busy" ? { worker, job: active } : null;
  };

  addReceipt = async (inbound: TurnInbound, key: string = inbound.key ?? "") => {
    const { adapter, log } = this.deps;
    try {
      const receipt = await adapter.addReceipt({
        messageId: inbound.messageId ?? null,
        channel: inbound.channel ?? null,
        thread: inbound.thread ?? null,
        key,
      });
      return receipt
        ? { ...receipt, messageId: receipt.messageId ?? inbound.messageId ?? null }
        : null;
    } catch (error) {
      log("warn", "receipt-add", errorMessage(error));
      return null;
    }
  };

  dropReceipts = async (job: JobRecord) => {
    const { adapter, jobs, log } = this.deps;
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

  steerIntoRunning = async (inbound: TurnInbound, kind: JobKind) => {
    const { attachments, jobs, isoNow, appendLog, log } = this.deps;
    const target = await this.steerTarget({ ...inbound, kind });
    if (!target) return null;
    const payload = attachments.expandAttachments({
      prompt: inbound.text,
      attachments: inbound.attachments,
    });
    let disposition = null;
    try {
      disposition = await target.worker.steer(payload);
    } catch (error) {
      log("warn", "steer", errorMessage(error));
    }
    if (!disposition) return null;
    target.job.steers = [
      ...(target.job.steers ?? []),
      {
        ts: inbound.dedupeId,
        messageId: null,
        at: isoNow(),
        text: inbound.text,
        chars: String(inbound.text ?? "").length,
        disposition,
        consumed: false,
        kind,
      },
    ];
    target.job.updatedAt = isoNow();
    jobs.save(target.job);
    appendLog({
      event: "steer",
      job: target.job.id,
      key: inbound.key,
      chars: String(inbound.text ?? "").length,
      disposition,
      kind,
    });
    return { job: target.job.id, outcome: "steered" };
  };

  replaceRunningTurn = async (inbound: TurnInbound): Promise<boolean> => {
    const { mapGet, workers, convs, jobs, appendLog, interrupt, log } = this.deps;
    const worker = mapGet(workers, inbound.key);
    if (!worker || worker.exited?.() || worker.steerMode !== "none") return false;
    const activeId = convs.get(inbound.key)?.activeJob;
    const active = activeId ? jobs.get(activeId) : null;
    if (!active || isFinished(active)) return false;
    appendLog({ event: "interject-cancel", job: active.id, key: inbound.key });
    await interrupt(active, { notice: false });
    try {
      await worker.abort?.();
    } catch (error) {
      log("warn", "interject-abort", errorMessage(error));
    }
    return true;
  };

  deliveredAsSteer = async (inbound: TurnInbound): Promise<boolean> => {
    const { attachments, prompts, adapter, log, isoNow, jobs, appendLog } = this.deps;
    const target = await this.steerTarget(inbound);
    if (!target) return false;
    const payload = attachments.expandAttachments({
      prompt: prompts.steerMessage({ adapter, inbound }),
      attachments: inbound.attachments,
      includeText: false,
    });
    let disposition = null;
    try {
      disposition = await target.worker.steer(payload);
    } catch (error) {
      log("warn", "steer", errorMessage(error));
    }
    if (!disposition) return false;
    const receipt = await this.addReceipt(inbound, target.job.key);
    target.job.steers = [
      ...(target.job.steers ?? []),
      {
        ts: inbound.dedupeId,
        messageId: inbound.messageId ?? null,
        at: isoNow(),
        text: inbound.text,
        chars: String(inbound.text ?? "").length,
        disposition,
        consumed: false,
      },
    ];
    if (receipt) {
      target.job.receipts = [...(target.job.receipts ?? []), receipt];
      jobs.save(target.job);
      if (isFinished(target.job)) await this.dropReceipts(target.job);
    }
    target.job.updatedAt = isoNow();
    jobs.save(target.job);
    appendLog({
      event: "steer",
      job: target.job.id,
      key: inbound.key,
      chars: String(inbound.text ?? "").length,
      disposition,
    });
    return true;
  };
}
