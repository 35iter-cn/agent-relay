import { matchNotice } from "../../application/use-cases/notice-emit.ts";
import type { BootNoticeRecord, RestartRecord } from "../../application/contracts/runtime.ts";
import type { SqliteDb } from "../../application/contracts/storage.ts";
import type { Notice } from "../../domain/notices/types.ts";
import { iso } from "./mappers.ts";
import {
  appendLoopRoundStamp,
  deleteThreadRelayHop,
  saveNotice,
  saveRestartRow,
  saveThreadRelayHop,
  setAlertMute,
  setThreadSpeakers,
} from "./write.ts";

const text = (value: unknown): string => (value == null ? "" : String(value));
const textOrNull = (value: unknown): string | null => (value == null ? null : String(value));
const num = (value: unknown): number => Number(value ?? 0);

export function createNoticeRepository(
  db: SqliteDb,
  metaGet: (key: string) => string | null,
  metaSet: (key: string, value: unknown) => void,
) {
  const notices = {
    get(id: unknown): Notice | null {
      if (!id) return null;
      const n = String(id).startsWith("ntc-")
        ? String(id)
        : `ntc-${String(id).replace(/^notice-/, "")}`;
      const row = db
        .query("SELECT * FROM notices WHERE id = ?")
        .get(Number(String(n).replace(/^ntc-/, "")));
      if (!row) return null;
      return {
        id: `ntc-${row.id}`,
        platform: "",
        messageId: textOrNull(row.message_id),
        sentAt: iso(row.sent_at) ?? new Date(Number(row.sent_at) || 0).toISOString(),
        ...(row.bot_id ? { botId: String(row.bot_id) } : {}),
        ...(row.code ? { code: String(row.code) } : {}),
        text: text(row.text),
        prompt: text(row.prompt),
      };
    },
    all(): Record<string, Notice> {
      const out: Record<string, Notice> = {};
      for (const row of db.query("SELECT * FROM notices ORDER BY id").all()) {
        const notice = notices.get(row.id);
        if (notice) out[`ntc-${row.id}`] = notice;
      }
      return out;
    },
    byMessageId(messageId: unknown): Notice | null {
      const row = db
        .query("SELECT * FROM notices WHERE message_id = ? ORDER BY sent_at DESC, id DESC LIMIT 1")
        .get(String(messageId ?? ""));
      return row ? notices.get(row.id) : null;
    },
    match(replyIds: unknown): Notice | null {
      return matchNotice(notices.all(), Array.isArray(replyIds) ? replyIds : []);
    },
    insert(notice: Notice, sentAtMs: number): void {
      saveNotice(db, notice, sentAtMs);
    },
    nextSeq(): number {
      const maxRow = Number(
        db.query("SELECT COALESCE(MAX(id), 0) AS id FROM notices").get()?.id ?? 0,
      );
      const seq = Math.max(Number(metaGet("notice_seq") ?? 0), maxRow) + 1;
      metaSet("notice_seq", seq);
      return seq;
    },
  };

  return notices;
}

export function createSeenRepository(db: SqliteDb) {
  const seen = {
    get(key: unknown): string | null {
      const text = String(key ?? "");
      if (!text) return null;
      const row = db
        .query("SELECT id FROM jobs WHERE dedupe_id = ? OR name = ? ORDER BY id DESC LIMIT 1")
        .get(text, text);
      if (row) return `job-${row.id}`;
      const steer = db
        .query("SELECT job_id FROM job_steers WHERE ts = ? ORDER BY job_id DESC LIMIT 1")
        .get(text);
      return steer ? `job-${steer.job_id}` : null;
    },
    has(key: unknown): boolean {
      return seen.get(key) != null;
    },
    set(_key: unknown, _id: unknown): void {
      void _key;
      void _id;
    },
    delete(_key: unknown): void {
      void _key;
    },
    prune(): void {},
  };

  return seen;
}

export interface RelayHopRow {
  count: number;
  ts?: number | string;
  noticed?: boolean;
}

export function createMetaRepository(
  db: SqliteDb,
  metaGet: (key: string) => string | null,
  metaSet: (key: string, value: unknown) => void,
) {
  const meta = {
    get: metaGet,
    set: (key: string, value: unknown) => metaSet(key, value),
    delete(key: unknown): void {
      metaSet(String(key), null);
    },
    getJson(key: unknown): unknown {
      const value = metaGet(String(key));
      if (!value) return null;
      try {
        return JSON.parse(value) as unknown;
      } catch {
        return null;
      }
    },
    setJson(key: unknown, value: unknown): void {
      metaSet(String(key), value == null ? null : JSON.stringify(value));
    },
    bootNotice(): BootNoticeRecord | null {
      const bootId = metaGet("boot_id");
      const at = metaGet("boot_at");
      const noticeId = metaGet("boot_notice_id");
      if (!bootId && !at && !noticeId) return null;
      return { bootId, at, noticeId };
    },
    setBootNotice(boot: BootNoticeRecord | null | undefined): void {
      metaSet("boot_id", boot?.bootId ?? null);
      metaSet("boot_at", boot?.at ?? null);
      metaSet("boot_notice_id", boot?.noticeId ?? null);
    },
    roundStamps(): string[] {
      return db
        .query("SELECT at FROM loop_round_stamps ORDER BY at")
        .all()
        .map((row) => iso(row.at))
        .filter((value): value is string => typeof value === "string");
    },
    addRoundStamp(atMs: number): void {
      appendLoopRoundStamp(db, atMs);
    },
    hop(thread: unknown): RelayHopRow | undefined {
      const row = db
        .query("SELECT count, ts, ts_text, noticed FROM thread_relay_hops WHERE thread_ts = ?")
        .get(String(thread ?? ""));
      if (!row) return undefined;
      return {
        count: num(row.count),
        ...(row.ts_text != null ? { ts: String(row.ts_text) } : {}),
        ...(row.noticed ? { noticed: true } : {}),
      };
    },
    setHop(thread: unknown, hop: { count?: unknown; ts?: unknown; noticed?: unknown }): void {
      saveThreadRelayHop(db, thread, hop);
    },
    deleteHop(thread: unknown): void {
      deleteThreadRelayHop(db, thread);
    },
    crossHost(): Record<string, number> {
      return (meta.getJson("cross_host_notices") as Record<string, number> | null) ?? {};
    },
    setCrossHost(value: Record<string, number>): void {
      meta.setJson("cross_host_notices", value);
    },
    threadSpeak(thread: unknown): string[] {
      return db
        .query("SELECT bot_id FROM thread_speakers WHERE thread_ts = ? ORDER BY rowid")
        .all(String(thread ?? ""))
        .map((row) => text(row.bot_id));
    },
    setThreadSpeak(thread: unknown, ids: unknown[]): void {
      setThreadSpeakers(db, thread, ids);
    },
    threadSpeakMap(): Record<string, string[]> {
      const out: Record<string, string[]> = {};
      for (const row of db
        .query("SELECT thread_ts, bot_id FROM thread_speakers ORDER BY rowid")
        .all()) {
        const key = text(row.thread_ts);
        (out[key] ??= []).push(text(row.bot_id));
      }
      return out;
    },
    alert(kind: unknown): string | null {
      const row = db.query("SELECT at FROM alert_mutes WHERE kind = ?").get(String(kind ?? ""));
      return row ? iso(row.at) : null;
    },
    setAlert(kind: unknown, atIso: unknown): void {
      setAlertMute(db, kind, atIso);
    },
  };

  return meta;
}

export function createRestartRepository(
  db: SqliteDb,
  proxyFor: <T extends object>(target: T, persist: (target: T) => void) => T,
  raw: <T extends object>(value: T) => T,
) {
  const restart = {
    get(): RestartRecord | null {
      const req = db.query("SELECT * FROM restart WHERE id = 1").get();
      if (!req) return null;
      const value: RestartRecord = {
        seq: num(req.seq),
        status: text(req.status),
        requestedAt: iso(req.requested_at) ?? "",
        reason: text(req.reason),
        waitMs: num(req.wait_ms),
        deadlineAt: iso(req.deadline_at),
        startedAt: iso(req.started_at),
        completedAt: iso(req.completed_at),
        waitedMs: req.waited_ms == null ? undefined : num(req.waited_ms),
        finishedJobs: req.finished_jobs == null ? undefined : num(req.finished_jobs),
        error: req.error == null ? null : String(req.error),
      };
      if (req.by) value.by = String(req.by);
      if (req.cancelled_at != null) value.cancelledAt = iso(req.cancelled_at);
      if (req.cancelled_by) value.cancelledBy = String(req.cancelled_by);
      return proxyFor(value, (target) => {
        saveRestartRowFull(db, target);
      });
    },
    save(value: RestartRecord): void {
      saveRestartRowFull(db, raw(value));
    },
    set(value: unknown): RestartRecord | null {
      const plain = raw((value ?? {}) as RestartRecord);
      saveRestartRowFull(db, plain);
      return restart.get();
    },
  };

  function saveRestartRowFull(db: SqliteDb, value: RestartRecord): void {
    saveRestartRow(db, value);
    const at = (key: keyof RestartRecord) => Date.parse(String(value?.[key] ?? "")) || null;
    db.query(
      "UPDATE restart SET by = ?, wait_ms = ?, started_at = ?, completed_at = ?, cancelled_at = ?, cancelled_by = ? WHERE id = 1",
    ).run(
      value?.by ?? null,
      Number.isFinite(Number(value?.waitMs)) ? Number(value.waitMs) : 0,
      at("startedAt"),
      at("completedAt"),
      at("cancelledAt"),
      value?.cancelledBy ?? null,
    );
  }

  return restart;
}
