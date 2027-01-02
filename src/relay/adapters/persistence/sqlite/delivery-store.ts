import type { SqliteDb } from "../../../../infra/sqlite/types.ts";
import type { DeliveryRepository } from "../../../application/ports/delivery.ts";
import {
  Delivery,
  type DeliveryPart,
  type DeliveryState,
  type DeliveryTarget,
} from "../../../domain/delivery/model.ts";

export class DeliveryStore implements DeliveryRepository {
  constructor(private readonly db: SqliteDb) {}

  private parts(deliveryId: string): DeliveryPart[] {
    return this.db
      .query("SELECT * FROM delivery_parts WHERE delivery_id = ? ORDER BY seq")
      .all(deliveryId)
      .map((row) => ({
        seq: Number(row.seq),
        messageId: row.message_id == null ? null : String(row.message_id),
        ...(row.hash == null ? {} : { hash: String(row.hash) }),
        ...(row.sent_at == null ? {} : { sentAt: Number(row.sent_at) }),
        ...(row.located ? { located: true } : {}),
        ...(row.kind == null ? {} : { kind: String(row.kind) }),
        ...(row.uncertain_since == null ? {} : { uncertainSince: Number(row.uncertain_since) }),
      }));
  }

  private fromRow(row: Record<string, unknown>): Delivery {
    return new Delivery({
      id: String(row.id),
      turnId: String(row.turn_id),
      target: {
        kind: String(row.target_kind) as "reply" | "notice",
        channel: row.channel == null ? null : String(row.channel),
        thread: row.thread == null ? null : String(row.thread),
        replyTo: row.reply_to == null ? null : String(row.reply_to),
        botId: row.bot_id == null ? null : String(row.bot_id),
        group: row.group_name == null ? null : String(row.group_name),
        title: row.title == null ? null : String(row.title),
      },
      content: String(row.content ?? ""),
      state: String(row.state) as DeliveryState,
      attempts: Number(row.attempts ?? 0),
      failedAt: row.failed_at == null ? null : Number(row.failed_at),
      error: row.error == null ? null : String(row.error),
      retryAt: row.retry_at == null ? null : Number(row.retry_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      parts: this.parts(String(row.id)),
    });
  }

  byId(id: string): Delivery | null {
    const row = this.db.query("SELECT * FROM deliveries WHERE id = ?").get(id);
    return row ? this.fromRow(row) : null;
  }

  byTurn(turnId: string): Delivery | null {
    const row = this.db.query("SELECT * FROM deliveries WHERE turn_id = ?").get(turnId);
    return row ? this.fromRow(row) : null;
  }

  create(input: {
    id: string;
    turnId: string;
    target: DeliveryTarget;
    content: string;
    state?: DeliveryState;
    now: number;
  }): Delivery {
    this.db
      .query(
        `INSERT INTO deliveries
         (id, turn_id, target_kind, channel, thread, reply_to, bot_id, group_name, title, content, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.turnId,
        input.target.kind,
        input.target.channel,
        input.target.thread,
        input.target.replyTo,
        input.target.botId,
        input.target.group,
        input.target.title,
        input.content,
        input.state ?? "pending",
        input.now,
        input.now,
      );
    return this.byId(input.id)!;
  }

  save(delivery: Delivery): void {
    const s = delivery.state;
    this.db
      .query(
        `UPDATE deliveries SET state = ?, attempts = ?, failed_at = ?, error = ?, retry_at = ?,
          channel = ?, thread = ?, reply_to = ?, bot_id = ?, group_name = ?, title = ?,
          updated_at = ? WHERE id = ?`,
      )
      .run(
        s.state,
        s.attempts,
        s.failedAt,
        s.error,
        s.retryAt,
        s.target.channel,
        s.target.thread,
        s.target.replyTo,
        s.target.botId,
        s.target.group,
        s.target.title,
        s.updatedAt,
        s.id,
      );
  }

  savePart(deliveryId: string, part: DeliveryPart): void {
    this.db
      .query(
        `INSERT INTO delivery_parts (delivery_id, seq, message_id, hash, sent_at, located, kind, uncertain_since)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(delivery_id, seq) DO UPDATE SET
           message_id = excluded.message_id, hash = excluded.hash, sent_at = excluded.sent_at,
           located = excluded.located, kind = excluded.kind, uncertain_since = excluded.uncertain_since`,
      )
      .run(
        deliveryId,
        part.seq,
        part.messageId,
        part.hash ?? null,
        part.sentAt ?? null,
        part.located ? 1 : 0,
        part.kind ?? null,
        part.uncertainSince ?? null,
      );
  }

  due(nowMs: number): Delivery[] {
    const rows = this.db
      .query(
        `SELECT * FROM deliveries WHERE state = 'retrying' AND (retry_at IS NULL OR retry_at <= ?)
         ORDER BY updated_at LIMIT 20`,
      )
      .all(nowMs);
    return rows.map((row) => this.fromRow(row));
  }

  list(): Delivery[] {
    return this.db
      .query("SELECT * FROM deliveries ORDER BY created_at")
      .all()
      .map((row) => this.fromRow(row));
  }
}
