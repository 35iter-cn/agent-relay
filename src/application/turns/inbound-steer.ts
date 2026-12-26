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
  MapOps,
  SeenStore,
  TurnInbound,
  WorkerRegistry,
} from "../contracts/runtime.ts";
import type { Notice } from "../../domain/notices/types.ts";
import type { JobKind } from "../../domain/jobs/types.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import { isFinished, kindOf } from "../../domain/jobs/model.ts";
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

function createTurnSteerImpl(input: TurnSteerDeps) {
  const {
    addresses,
    attachments,
    adapter,
    log,
    appendLog,
    isoNow,
    prompts,
    jobs,
    convs,
    seen,
    workers,
    mapGet,
    interrupt,
    acceptJob,
    guardBacklog,
    startProgress,
    drainInbox,
  } = input;

  async function probe(key: string) {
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
  }

  function releaseWaiter(key: string) {
    let touched = false;
    for (const job of jobs.list()) {
      if (!job || job.waitFor !== "settled" || job.key !== key) continue;
      delete job.waitFor;
      job.updatedAt = isoNow();
      jobs.save(job);
      touched = true;
    }
    return touched;
  }

  function allowsJoin(inbound: TurnInbound): boolean {
    const kind = kindOf({ kind: inbound.kind ?? "conversation" });
    return kind === "conversation" || kind === "wake";
  }

  /**
   * With a db and the job/row has an address, decide busy by row; otherwise fall back to activeJob on the display key (the no-db unit-test path).
   */
  function keyIsBusy(key: string, job: JobRecord | null = null) {
    // When asking "is this key still held by someone", the asking row itself does not count as holding it: a delivery retry is this row
    // waiting on itself, and counting itself as busy would mean the retry never happens.
    const excludeJobId = job ? Number(String(job.id ?? "").replace(/^job-/, "")) : null;
    const address = addresses.jobAddress(job, job?.key ?? key);
    if (address) return addresses.addressBusy(address, { excludeJobId });
    const activeId = convs.get(key)?.activeJob;
    if (!activeId) return false;
    const holder = jobs.get(activeId);
    if (!holder) return false;
    return !isFinished(holder) && holder.id !== job?.id;
  }

  async function handleNoticeReply(inbound: TurnInbound, notice: Notice) {
    // A notice posted as a channel root is context, not a session: the reply joins
    // the ordinary thread conversation keyed by that root and the bot that owns it.
    const key = String(inbound.key ?? "") || `notice-${notice.id}`;
    const keyed: TurnInbound = {
      ...inbound,
      key,
      session: adapter.sessionFor(key),
      noticeId: notice.id,
      rootText: notice.text ?? inbound.text,
    };
    // A reply in a notice's thread is still a word to the turn that thread belongs to:
    // while that turn runs it interjects, instead of queueing a second job behind it.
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
      job.status = "failed";
      job.error = "queue-backlog";
      job.updatedAt = isoNow();
      jobs.save(job);
      seen.delete(keyed.dedupeId);
      return "backlog";
    }
    startProgress(job);
    drainInbox();
    return "accepted";
  }

  async function steerTarget(inbound: TurnInbound) {
    if (!allowsJoin(inbound)) return null;
    const worker = mapGet(workers, inbound.key);
    if (!worker || worker.exited()) return null;
    const activeId = convs.get(inbound.key)?.activeJob;
    const active = activeId ? jobs.get(activeId) : null;
    if (!active || isFinished(active)) return null;
    const snapshot = await probe(inbound.key);
    return snapshot.kind === "busy" ? { worker, job: active } : null;
  }

  async function addReceipt(inbound: TurnInbound, key: string = inbound.key ?? "") {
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
  }

  async function dropReceipts(job: JobRecord) {
    const receipts = job.receipts ?? [];
    job.receipts = [];
    jobs.save(job);
    if (!receipts.length) return;
    for (const receipt of receipts) {
      try {
        // The channel and bot travel with the receipt: by now the job's inbound context is gone,
        // and a platform's fallback channel is its default group, not this message's.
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
  }

  // A wake is the relay's own brief, not a person's message: it steers the words as they
  // are, without a `<message>` block naming a sender who never wrote them.
  async function steerIntoRunning(inbound: TurnInbound, kind: JobKind) {
    const target = await steerTarget({ ...inbound, kind });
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
  }

  /**
   * ACP refuses a second prompt on a live session, so a new message *replaces*
   * the running turn instead of waiting behind it: stop the turn, then let the
   * message become its own job. A harness with a native steer keeps steering.
   */
  async function replaceRunningTurn(inbound: TurnInbound) {
    const worker = mapGet(workers, inbound.key);
    if (!worker || worker.exited?.() || worker.steerMode !== "none") return false;
    const activeId = convs.get(inbound.key)?.activeJob;
    const active = activeId ? jobs.get(activeId) : null;
    if (!active || isFinished(active)) return false;
    appendLog({ event: "interject-cancel", job: active.id, key: inbound.key });
    // Mark the job interrupted *before* the worker settles: the cancelled turn emits
    // its final message_end and agent_settled, and the stale result must find a
    // finished job, not a live one.
    // No "reply to continue" notice: the message that caused the stop is already here.
    await interrupt(active, { notice: false });
    try {
      await worker.abort?.();
    } catch (error) {
      log("warn", "interject-abort", errorMessage(error));
    }
    return true;
  }

  async function deliveredAsSteer(inbound: TurnInbound) {
    const target = await steerTarget(inbound);
    if (!target) return false;
    // Same block a turn's own message gets, so the session can tell who said it and where
    // the text ends; the attachment paths already ride inside it, only images take the side channel.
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
    if (!disposition) {
      return false;
    }
    const receipt = await addReceipt(inbound, target.job.key);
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
      if (isFinished(target.job)) await dropReceipts(target.job);
    }
    target.job.updatedAt = isoNow();
    jobs.save(target.job);
    // The row is the record: a restart must still know the words that were interjected.
    appendLog({
      event: "steer",
      job: target.job.id,
      key: inbound.key,
      chars: String(inbound.text ?? "").length,
      disposition,
    });
    return true;
  }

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

export class TurnSteer {
  private readonly impl: ReturnType<typeof createTurnSteerImpl>;
  constructor(deps: TurnSteerDeps) {
    this.impl = createTurnSteerImpl(deps);
  }
  probe = (...args: Parameters<ReturnType<typeof createTurnSteerImpl>["probe"]>) =>
    this.impl.probe(...args);
  releaseWaiter = (...args: Parameters<ReturnType<typeof createTurnSteerImpl>["releaseWaiter"]>) =>
    this.impl.releaseWaiter(...args);
  allowsJoin = (...args: Parameters<ReturnType<typeof createTurnSteerImpl>["allowsJoin"]>) =>
    this.impl.allowsJoin(...args);
  keyIsBusy = (...args: Parameters<ReturnType<typeof createTurnSteerImpl>["keyIsBusy"]>) =>
    this.impl.keyIsBusy(...args);
  handleNoticeReply = (
    ...args: Parameters<ReturnType<typeof createTurnSteerImpl>["handleNoticeReply"]>
  ) => this.impl.handleNoticeReply(...args);
  steerTarget = (...args: Parameters<ReturnType<typeof createTurnSteerImpl>["steerTarget"]>) =>
    this.impl.steerTarget(...args);
  addReceipt = (...args: Parameters<ReturnType<typeof createTurnSteerImpl>["addReceipt"]>) =>
    this.impl.addReceipt(...args);
  dropReceipts = (...args: Parameters<ReturnType<typeof createTurnSteerImpl>["dropReceipts"]>) =>
    this.impl.dropReceipts(...args);
  steerIntoRunning = (
    ...args: Parameters<ReturnType<typeof createTurnSteerImpl>["steerIntoRunning"]>
  ) => this.impl.steerIntoRunning(...args);
  replaceRunningTurn = (
    ...args: Parameters<ReturnType<typeof createTurnSteerImpl>["replaceRunningTurn"]>
  ) => this.impl.replaceRunningTurn(...args);
  deliveredAsSteer = (
    ...args: Parameters<ReturnType<typeof createTurnSteerImpl>["deliveredAsSteer"]>
  ) => this.impl.deliveredAsSteer(...args);
}
