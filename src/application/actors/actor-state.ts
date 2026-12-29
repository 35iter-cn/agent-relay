import type { AddressRepository } from "../contracts/persistence.ts";
import type { TimerHandle, Timers } from "../contracts/clock.ts";
import type { RoundLoop } from "../../domain/loops/types.ts";
import type { JobRecord } from "../contracts/runtime.ts";
import type {
  InteractionRecord,
  JobInboundRecord,
  SessionDelivery,
  SyntheticBuffer,
  WorkerHandle,
} from "../contracts/runtime.ts";

export type SessionFrameHandler = (record: InteractionRecord) => void;

export class ActorState {
  private readonly workers = new Map<unknown, WorkerHandle>();
  private readonly children = new Map<unknown, WorkerHandle>();
  private readonly idleTimers = new Map<unknown, TimerHandle>();
  private readonly deliveries = new Map<unknown, SessionDelivery>();
  private readonly synthetic = new Map<unknown, SyntheticBuffer>();
  private readonly notes = new Map<unknown, string>();
  private readonly handlers = new Map<unknown, SessionFrameHandler>();
  private readonly inbounds = new Map<unknown, JobInboundRecord>();
  private readonly lastText = new Map<unknown, string>();
  private readonly runningIds = new Set<unknown>();
  private readonly loops = new Map<unknown, RoundLoop>();
  private readonly stallTimers = new Map<unknown, TimerHandle>();

  constructor(private readonly addresses: AddressRepository) {}

  addressSlot(
    key: string,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): string {
    return this.addresses.addressSlot(key, job);
  }

  workerFor(
    key: string,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): WorkerHandle | undefined {
    const slot = this.addressSlot(key, job);
    return this.workers.get(slot) ?? (slot === key ? undefined : this.workers.get(key));
  }

  storeWorker(
    key: string,
    worker: WorkerHandle,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): void {
    const slot = this.addressSlot(key, job);
    this.workers.set(slot, worker);
    if (slot !== key) this.workers.delete(key);
  }

  dropWorker(
    key: string,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): void {
    const slot = this.addressSlot(key, job);
    this.workers.delete(slot);
    if (slot !== key) this.workers.delete(key);
  }

  childFor(
    key: string,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): WorkerHandle | undefined {
    const slot = this.addressSlot(key, job);
    return this.children.get(slot) ?? (slot === key ? undefined : this.children.get(key));
  }

  hasChild(
    key: string,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): boolean {
    const slot = this.addressSlot(key, job);
    return this.children.has(slot) || (slot !== key && this.children.has(key));
  }

  storeChild(
    key: string,
    worker: WorkerHandle,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): void {
    const slot = this.addressSlot(key, job);
    this.children.set(slot, worker);
    if (slot !== key) this.children.delete(key);
  }

  dropChild(
    key: string,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): void {
    const slot = this.addressSlot(key, job);
    this.children.delete(slot);
    if (slot !== key) this.children.delete(key);
  }

  loopFor(jobId: unknown): RoundLoop | undefined {
    return this.loops.get(String(jobId));
  }

  setLoop(jobId: unknown, loop: RoundLoop): void {
    this.loops.set(String(jobId), loop);
  }

  clearLoop(jobId: unknown): void {
    this.loops.delete(String(jobId));
  }

  stallTimerFor(key: string): TimerHandle | undefined {
    return this.stallTimers.get(key);
  }

  setStallTimer(key: string, timer: TimerHandle): void {
    this.stallTimers.set(key, timer);
  }

  clearStallTimer(key: string): void {
    this.stallTimers.delete(key);
  }

  idleTimerFor(
    key: string,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): TimerHandle | undefined {
    const slot = this.addressSlot(key, job);
    return this.idleTimers.get(slot) ?? (slot === key ? undefined : this.idleTimers.get(key));
  }

  setIdleTimer(
    key: string,
    timer: TimerHandle,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): void {
    const slot = this.addressSlot(key, job);
    this.idleTimers.set(slot, timer);
    if (slot !== key) this.idleTimers.delete(key);
  }

  dropIdleTimer(
    key: string,
    job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
  ): void {
    const slot = this.addressSlot(key, job);
    this.idleTimers.delete(slot);
    if (slot !== key) this.idleTimers.delete(key);
  }

  deliveryFor(key: unknown): SessionDelivery | undefined {
    return this.deliveries.get(key);
  }

  setDelivery(key: unknown, delivery: SessionDelivery): void {
    this.deliveries.set(key, delivery);
  }

  dropDelivery(key: unknown): void {
    this.deliveries.delete(key);
  }

  syntheticFor(key: unknown): SyntheticBuffer | undefined {
    return this.synthetic.get(key);
  }

  setSynthetic(key: unknown, buffer: SyntheticBuffer): void {
    this.synthetic.set(key, buffer);
  }

  dropSynthetic(key: unknown): void {
    this.synthetic.delete(key);
  }

  setNote(jobId: unknown, code: string): void {
    this.notes.set(jobId, code);
  }

  takeNote(jobId: unknown): string | undefined {
    const note = this.notes.get(jobId);
    this.notes.delete(jobId);
    return note;
  }

  clearNote(jobId: unknown): void {
    this.notes.delete(jobId);
  }

  handlerFor(key: string): SessionFrameHandler | undefined {
    return this.handlers.get(key);
  }

  setHandler(key: string, handler: SessionFrameHandler): void {
    this.handlers.set(key, handler);
  }

  clearHandler(key: string): void {
    this.handlers.delete(key);
  }

  inboundFor(jobId: unknown): JobInboundRecord | undefined {
    return this.inbounds.get(jobId);
  }

  setInbound(jobId: unknown, inbound: JobInboundRecord): void {
    this.inbounds.set(jobId, inbound);
  }

  clearInbound(jobId: unknown): void {
    this.inbounds.delete(jobId);
  }

  lastTextFor(key: unknown): string | undefined {
    return this.lastText.get(key);
  }

  rememberText(key: unknown, text: string): void {
    this.lastText.set(key, text);
  }

  markRunning(jobId: unknown): void {
    this.runningIds.add(jobId);
  }

  unmarkRunning(jobId: unknown): void {
    this.runningIds.delete(jobId);
  }

  runningCount(): number {
    return this.runningIds.size;
  }

  hasRunning(jobId: unknown): boolean {
    return this.runningIds.has(jobId);
  }

  closeAll(timers: Pick<Timers, "clearTimeout" | "clearInterval">): void {
    for (const timer of this.idleTimers.values()) timers.clearTimeout(timer);
    for (const timer of this.stallTimers.values()) timers.clearInterval(timer);
    for (const buffer of this.synthetic.values()) {
      if (buffer.timer) timers.clearTimeout(buffer.timer);
    }
    for (const delivery of this.deliveries.values()) delivery.off?.();
    this.idleTimers.clear();
    this.stallTimers.clear();
    this.synthetic.clear();
    this.deliveries.clear();
    this.handlers.clear();
    this.notes.clear();
    this.inbounds.clear();
    this.loops.clear();
    this.runningIds.clear();
  }

  workerValues(): WorkerHandle[] {
    return [...this.workers.values()];
  }

  childValues(): WorkerHandle[] {
    return [...this.children.values()];
  }

  dropAllWorkers(): void {
    this.workers.clear();
    this.children.clear();
  }
}
