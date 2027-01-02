import type { MediaFile } from "../../../shared/messaging.ts";

export interface MediaPayload {
  text: string;
  files: MediaFile[];
  invalid: string[];
}

export interface DeliveryTarget {
  kind: "reply" | "notice";
  channel: string | null;
  thread: string | null;
  replyTo: string | null;
  botId: string | null;
  group: string | null;
  title: string | null;
}

export type DeliveryState = "pending" | "retrying" | "delivered" | "failed" | "quiet";

export interface DeliveryPart {
  seq: number;
  messageId: string | null;
  hash?: string;
  sentAt?: number;
  located?: boolean;
  kind?: "media" | string;
  uncertainSince?: number;
}

export interface DeliveryStateRecord {
  id: string;
  turnId: string;
  target: DeliveryTarget;
  content: string;
  state: DeliveryState;
  attempts: number;
  failedAt: number | null;
  error: string | null;
  retryAt: number | null;
  createdAt: number;
  updatedAt: number;
  parts: DeliveryPart[];
}

export class Delivery {
  constructor(readonly state: DeliveryStateRecord) {}

  get id(): string {
    return this.state.id;
  }

  get stateName(): DeliveryState {
    return this.state.state;
  }

  scheduleRetry(retryAt: number, error: string, at: number): DeliveryStateRecord {
    this.state.state = "retrying";
    this.state.retryAt = retryAt;
    this.state.error = error;
    this.state.failedAt ??= at;
    this.state.attempts += 1;
    this.state.updatedAt = at;
    return this.state;
  }

  markFailed(error: string, at: number): DeliveryStateRecord {
    this.state.state = "failed";
    this.state.error = error;
    this.state.failedAt ??= at;
    this.state.retryAt = null;
    this.state.updatedAt = at;
    return this.state;
  }

  markDelivered(at: number): DeliveryStateRecord {
    this.state.state = "delivered";
    this.state.retryAt = null;
    this.state.error = null;
    this.state.updatedAt = at;
    return this.state;
  }

  markQuiet(at: number): DeliveryStateRecord {
    this.state.state = "quiet";
    this.state.retryAt = null;
    this.state.updatedAt = at;
    return this.state;
  }

  retryReady(at: number): DeliveryStateRecord {
    this.state.state = "pending";
    this.state.retryAt = null;
    this.state.updatedAt = at;
    return this.state;
  }

  setPart(part: DeliveryPart): DeliveryStateRecord {
    this.state.parts = [...this.state.parts.filter((entry) => entry.seq !== part.seq), part].sort(
      (a, b) => a.seq - b.seq,
    );
    return this.state;
  }
}
