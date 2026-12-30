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
} from "../contracts/runtime.ts";
import type { ActorState } from "./actor-state.ts";
import type { WorkerHandle } from "../contracts/runtime.ts";
import type { Receipt } from "../contracts/messaging.ts";
import type { Notice } from "../../domain/notices/types.ts";
import type { JobKind } from "../../domain/jobs/types.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import { log } from "../shared/log.ts";
import { isFinished, kindOf } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import { formatSlackTs } from "../../domain/shared/time.ts";

const PROBE_TIMEOUT_MS = 2_000;

export interface TurnSteerDepsClock {
  isoNow: () => string;
  now: () => number;
}

export interface TurnSteerDepsStores {
  jobs: JobStore;
  convs: ConversationStore;
  seen: SeenStore;
  runtime: ActorState;
}

export interface TurnSteerDepsFns {
  acceptJob: AcceptJobFn;
  guardBacklog: GuardBacklogFn;
  interrupt: InterruptFn;
  drainInbox: () => void;
  startProgress: JobVoidCallback;
  clearProgress: JobVoidCallback;
}

export interface TurnSteerDepsPlatform {
  adapter: PlatformAdapter;
  addresses: AddressRepository;
  attachments: AttachmentPort;
  prompts: PromptLibrary;
  appendLog: (record: Record<string, unknown>) => void;
}

export interface TurnSteerDeps {
  clock: TurnSteerDepsClock;
  stores: TurnSteerDepsStores;
  fns: TurnSteerDepsFns;
  platform: TurnSteerDepsPlatform;
}

export interface TurnSteerOps {
  probe(key: string): Promise<{ kind: string; pending: number }>;
  releaseWaiter(key: string): boolean;
  allowsJoin(inbound: TurnInbound): boolean;
  keyIsBusy(key: string, job?: JobRecord | null): boolean;
  handleNoticeReply(inbound: TurnInbound, notice: Notice): Promise<string>;
  steerTarget(inbound: TurnInbound): Promise<{ worker: WorkerHandle; job: JobRecord } | null>;
  addReceipt(inbound: TurnInbound, key?: string): Promise<Receipt | null>;
  dropReceipts(job: JobRecord): Promise<void>;
  steerIntoRunning(
    inbound: TurnInbound,
    kind: SteerKind,
  ): Promise<{ job: string; outcome: string } | null>;
  replaceRunningTurn(inbound: TurnInbound): Promise<boolean>;
  deliveredAsSteer(inbound: TurnInbound): Promise<boolean>;
}

export type SteerKind = JobKind;

export function makeTurnSteer(deps: TurnSteerDeps): TurnSteerOps {
  const probe = async (key: string) => {
    const worker = deps.stores.runtime.workerFor(key);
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

  const releaseWaiter = (key: string): boolean => {
    const { jobs } = deps.stores;
    const { isoNow } = deps.clock;
    let touched = false;
    for (const job of jobs.list()) {
      if (!job || job.waitFor !== "settled" || job.key !== key) continue;
      new Job(job).releaseWait({ at: isoNow() });
      jobs.save(job);
      touched = true;
    }
    return touched;
  };

  const allowsJoin = (inbound: TurnInbound): boolean => {
    const kind = kindOf({ kind: inbound.kind ?? "conversation" });
    return kind === "conversation" || kind === "wake";
  };

  const keyIsBusy = (key: string, job: JobRecord | null = null): boolean => {
    const { addresses } = deps.platform;
    const { convs, jobs } = deps.stores;
    const excludeJobId = job ? Number(String(job.id ?? "").replace(/^job-/, "")) : null;
    const address = addresses.jobAddress(job, job?.key ?? key);
    if (address) return addresses.addressBusy(address, { excludeJobId });
    const activeId = convs.get(key)?.activeJob;
    if (!activeId) return false;
    const holder = jobs.get(activeId);
    if (!holder) return false;
    return !isFinished(holder) && holder.id !== job?.id;
  };

  const handleNoticeReply = async (inbound: TurnInbound, notice: Notice) => {
    const { adapter, appendLog } = deps.platform;
    const { seen, jobs } = deps.stores;
    const { acceptJob, guardBacklog, startProgress, drainInbox } = deps.fns;
    const { isoNow } = deps.clock;
    const key = String(inbound.key ?? "") || `notice-${notice.id}`;
    const keyed: TurnInbound = {
      ...inbound,
      key,
      session: adapter.sessionFor(key),
      noticeId: notice.id,
      rootText: notice.text ?? inbound.text,
    };
    if (!(await replaceRunningTurn(keyed)) && (await deliveredAsSteer(keyed))) {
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

  const steerTarget = async (inbound: TurnInbound) => {
    const { convs, jobs, runtime } = deps.stores;
    if (!allowsJoin(inbound)) return null;
    const worker = runtime.workerFor(inbound.key);
    if (!worker || worker.exited()) return null;
    const activeId = convs.get(inbound.key)?.activeJob;
    const active = activeId ? jobs.get(activeId) : null;
    if (!active || isFinished(active)) return null;
    const snapshot = await probe(inbound.key);
    return snapshot.kind === "busy" ? { worker, job: active } : null;
  };

  const addReceipt = async (inbound: TurnInbound, key: string = inbound.key ?? "") => {
    const { adapter } = deps.platform;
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

  const dropReceipts = async (passed: JobRecord) => {
    const { adapter } = deps.platform;
    const { jobs } = deps.stores;
    const job = jobs.get(String(passed.id)) ?? passed;
    const receipts = job.receipts ?? [];
    new Job(job).clearReceipts();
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

  const steerIntoRunning = async (inbound: TurnInbound, kind: JobKind) => {
    const { attachments, appendLog } = deps.platform;
    const { jobs } = deps.stores;
    const { isoNow, now } = deps.clock;
    const target = await steerTarget({ ...inbound, kind });
    if (!target) return null;
    const promptText =
      kind === "wake"
        ? deps.platform.prompts.scheduledSteer({
            adapter: deps.platform.adapter,
            inbound,
            task_kind: "wake",
            schedule_name: String(inbound.name ?? ""),
            schedule_at: String(inbound.dueAt ?? ""),
            schedule_late_seconds:
              Number(inbound.lateMs) > 0 ? String(Math.round(Number(inbound.lateMs) / 1000)) : "",
            schedule_ts: formatSlackTs(now()),
            brief: String(inbound.text ?? ""),
          })
        : inbound.text;
    const payload = attachments.expandAttachments({
      prompt: promptText,
      attachments: inbound.attachments,
    });
    let disposition = null;
    try {
      disposition = await target.worker.steer(payload);
    } catch (error) {
      log("warn", "steer", errorMessage(error));
    }
    if (!disposition) return null;
    const current = jobs.get(String(target.job.id)) ?? target.job;
    new Job(current).addSteer({
      ts: inbound.dedupeId,
      messageId: null,
      at: isoNow(),
      text: inbound.text,
      chars: String(inbound.text ?? "").length,
      disposition,
      consumed: false,
      kind,
    });
    new Job(current).touch(isoNow());
    jobs.save(current);
    appendLog({
      event: "steer",
      job: current.id,
      key: inbound.key,
      chars: String(inbound.text ?? "").length,
      disposition,
      kind,
    });
    return { job: current.id, outcome: "steered" };
  };

  const replaceRunningTurn = async (inbound: TurnInbound): Promise<boolean> => {
    const { convs, jobs, runtime } = deps.stores;
    const { appendLog } = deps.platform;
    const { interrupt } = deps.fns;
    const worker = runtime.workerFor(inbound.key);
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

  const deliveredAsSteer = async (inbound: TurnInbound): Promise<boolean> => {
    const { attachments, prompts, adapter, appendLog } = deps.platform;
    const { isoNow } = deps.clock;
    const { jobs } = deps.stores;
    const target = await steerTarget(inbound);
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
    const receipt = await addReceipt(inbound, target.job.key);
    if (receipt) {
      await deps.fns.clearProgress(target.job);
      await dropReceipts(target.job);
    }
    const current = jobs.get(String(target.job.id)) ?? target.job;
    new Job(current).addSteer({
      ts: inbound.dedupeId,
      messageId: inbound.messageId ?? null,
      at: isoNow(),
      text: inbound.text,
      chars: String(inbound.text ?? "").length,
      disposition,
      consumed: false,
    });
    if (receipt) {
      new Job(current).addReceipt(receipt);
      jobs.save(current);
      if (isFinished(current)) await dropReceipts(current);
    }
    new Job(current).touch(isoNow());
    jobs.save(current);
    appendLog({
      event: "steer",
      job: current.id,
      key: inbound.key,
      chars: String(inbound.text ?? "").length,
      disposition,
    });
    return true;
  };

  return {
    probe,
    releaseWaiter,
    allowsJoin,
    keyIsBusy,
    handleNoticeReply,
    steerTarget,
    addReceipt,
    dropReceipts,
    steerIntoRunning,
    replaceRunningTurn,
    deliveredAsSteer,
  };
}
