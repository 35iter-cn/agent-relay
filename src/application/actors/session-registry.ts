import type { AddressRepository } from "../contracts/persistence.ts";
import type { TimerHandle } from "../contracts/clock.ts";
import type { RoundLoop } from "../../domain/loops/types.ts";
import type {
  InteractionRecord,
  JobInboundRecord,
  SessionDelivery,
  SyntheticBuffer,
  WorkerHandle,
} from "../contracts/runtime.ts";

export type SessionFrameHandler = (record: InteractionRecord) => void;

export class SessionRegistry {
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

  constructor(private readonly addresses: AddressRepository) {}

  slotFor(key: string, job: object | null = null): string {
    return this.addresses.slotFor(key, job);
  }

  workerFor(key: string, job: object | null = null): WorkerHandle | undefined {
    const slot = this.slotFor(key, job);
    return this.workers.get(slot) ?? (slot === key ? undefined : this.workers.get(key));
  }

  storeWorker(key: string, worker: WorkerHandle, job: object | null = null): void {
    const slot = this.slotFor(key, job);
    this.workers.set(slot, worker);
    if (slot !== key) this.workers.delete(key);
  }

  dropWorker(key: string, job: object | null = null): void {
    const slot = this.slotFor(key, job);
    this.workers.delete(slot);
    if (slot !== key) this.workers.delete(key);
  }

  childFor(key: string, job: object | null = null): WorkerHandle | undefined {
    const slot = this.slotFor(key, job);
    return this.children.get(slot) ?? (slot === key ? undefined : this.children.get(key));
  }

  hasChild(key: string, job: object | null = null): boolean {
    const slot = this.slotFor(key, job);
    return this.children.has(slot) || (slot !== key && this.children.has(key));
  }

  storeChild(key: string, worker: WorkerHandle, job: object | null = null): void {
    const slot = this.slotFor(key, job);
    this.children.set(slot, worker);
    if (slot !== key) this.children.delete(key);
  }

  dropChild(key: string, job: object | null = null): void {
    const slot = this.slotFor(key, job);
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

  idleTimerFor(key: string, job: object | null = null): TimerHandle | undefined {
    const slot = this.slotFor(key, job);
    return this.idleTimers.get(slot) ?? (slot === key ? undefined : this.idleTimers.get(key));
  }

  setIdleTimer(key: string, timer: TimerHandle, job: object | null = null): void {
    const slot = this.slotFor(key, job);
    this.idleTimers.set(slot, timer);
    if (slot !== key) this.idleTimers.delete(key);
  }

  dropIdleTimer(key: string, job: object | null = null): void {
    const slot = this.slotFor(key, job);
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
}
