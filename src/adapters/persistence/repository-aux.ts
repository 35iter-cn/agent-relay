import { matchNotice } from "../../application/use-cases/notice-emit.ts";
import { iso } from "./mappers.ts";
import { appendLoopRoundStamp, deleteThreadRelayHop, saveNotice, saveRestartRow, saveThreadRelayHop, setAlertMute, setThreadSpeakers } from "./write.ts";

export function createNoticeRepository(db: any, metaGet: any, metaSet: any) {
  const notices = {
    get(id: any) {
      if (!id) return null;
      const n = /^ntc-/.test(String(id)) ? String(id) : `ntc-${String(id).replace(/^notice-/, "")}`;
      const row = db.query("SELECT * FROM notices WHERE id = ?").get(Number(String(n).replace(/^ntc-/, "")));
      if (!row) return null;
      return {
        id: `ntc-${row.id}`,
        platform: "",
        messageId: row.message_id ?? null,
        sentAt: iso(row.sent_at) ?? new Date(Number(row.sent_at) || 0).toISOString(),
        ...(row.bot_id ? { botId: row.bot_id } : {}),
        ...(row.code ? { code: row.code } : {}),
        text: row.text ?? "",
        prompt: row.prompt ?? "",
      };
    },
    all() {
      const out: Record<string, any> = {};
      for (const row of db.query("SELECT * FROM notices ORDER BY id").all()) {
        out[`ntc-${row.id}`] = notices.get(row.id);
      }
      return out;
    },
    byMessageId(messageId: any) {
      const row = db.query("SELECT * FROM notices WHERE message_id = ? ORDER BY sent_at DESC, id DESC LIMIT 1").get(String(messageId ?? ""));
      return row ? notices.get(row.id) : null;
    },
    match(replyIds: any) {
      return matchNotice(notices.all(), replyIds as any[]);
    },
    insert(notice: any, sentAtMs: number) {
      saveNotice(db, notice, sentAtMs);
    },
    nextSeq(): number {
      const maxRow = Number(db.query("SELECT COALESCE(MAX(id), 0) AS id FROM notices").get()?.id ?? 0);
      const seq = Math.max(Number(metaGet("notice_seq") ?? 0), maxRow) + 1;
      metaSet("notice_seq", seq);
      return seq;
    },
  };


  return notices;
}

export function createSeenRepository(db: any) {
  const seen = {
    get(key: any): string | null {
      const text = String(key ?? "");
      if (!text) return null;
      const row = db.query("SELECT id FROM jobs WHERE dedupe_id = ? OR name = ? ORDER BY id DESC LIMIT 1").get(text, text);
      if (row) return `job-${row.id}`;
      const steer = db.query("SELECT job_id FROM job_steers WHERE ts = ? ORDER BY job_id DESC LIMIT 1").get(text);
      return steer ? `job-${steer.job_id}` : null;
    },
    has(key: any): boolean {
      return seen.get(key) != null;
    },
    set(_key: any, _id: any): void {},
    delete(_key: any): void {},
    prune(): void {},
  };


  return seen;
}

export function createMetaRepository(db: any, metaGet: any, metaSet: any) {
  const meta = {
    get: metaGet,
    set: metaSet,
    delete(key: any) {
      metaSet(key, null);
    },
    getJson(key: any): any {
      const value = metaGet(key);
      if (!value) return null;
      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    },
    setJson(key: any, value: any) {
      metaSet(key, value == null ? null : JSON.stringify(value));
    },
    bootNotice() {
      const bootId = metaGet("boot_id");
      const at = metaGet("boot_at");
      const noticeId = metaGet("boot_notice_id");
      if (!bootId && !at && !noticeId) return null;
      return { bootId, at, noticeId };
    },
    setBootNotice(boot: any) {
      metaSet("boot_id", boot?.bootId ?? null);
      metaSet("boot_at", boot?.at ?? null);
      metaSet("boot_notice_id", boot?.noticeId ?? null);
    },
    roundStamps(): string[] {
      return db.query("SELECT at FROM loop_round_stamps ORDER BY at").all().map((row: any) => iso(row.at)).filter(Boolean) as string[];
    },
    addRoundStamp(atMs: number) {
      appendLoopRoundStamp(db, atMs);
    },
    hop(thread: any) {
      const row = db.query("SELECT count, ts, ts_text, noticed FROM thread_relay_hops WHERE thread_ts = ?").get(String(thread ?? ""));
      if (!row) return undefined;
      return { count: row.count, ...(row.ts_text != null ? { ts: row.ts_text } : {}), ...(row.noticed ? { noticed: true } : {}) };
    },
    setHop(thread: any, hop: any) {
      saveThreadRelayHop(db, thread, hop);
    },
    deleteHop(thread: any) {
      deleteThreadRelayHop(db, thread);
    },
    crossHost(): Record<string, number> {
      return meta.getJson("cross_host_notices") ?? {};
    },
    setCrossHost(value: any) {
      meta.setJson("cross_host_notices", value);
    },
    threadSpeak(thread: any): string[] {
      return db.query("SELECT bot_id FROM thread_speakers WHERE thread_ts = ? ORDER BY rowid").all(String(thread ?? "")).map((row: any) => row.bot_id);
    },
    setThreadSpeak(thread: any, ids: any[]) {
      setThreadSpeakers(db, thread, ids);
    },
    threadSpeakMap(): Record<string, string[]> {
      const out: Record<string, string[]> = {};
      for (const row of db.query("SELECT thread_ts, bot_id FROM thread_speakers ORDER BY rowid").all()) {
        (out[row.thread_ts] ??= []).push(row.bot_id);
      }
      return out;
    },
    alert(kind: any): string | null {
      const row = db.query("SELECT at FROM alert_mutes WHERE kind = ?").get(String(kind ?? ""));
      return row ? iso(row.at) : null;
    },
    setAlert(kind: any, atIso: any) {
      setAlertMute(db, kind, atIso);
    },
  };


  return meta;
}

export function createRestartRepository(db: any, proxyFor: any, raw: any) {
  const restart = {
    get() {
      const req = db.query("SELECT * FROM restart WHERE id = 1").get();
      if (!req) return null;
      const value: any = {
        seq: req.seq,
        status: req.status,
        requestedAt: iso(req.requested_at),
        reason: req.reason ?? "",
        waitMs: req.wait_ms ?? 0,
        deadlineAt: iso(req.deadline_at),
        startedAt: iso(req.started_at),
        completedAt: iso(req.completed_at),
        waitedMs: req.waited_ms,
        finishedJobs: req.finished_jobs,
        error: req.error ?? null,
      };
      if (req.by) value.by = req.by;
      if (req.cancelled_at != null) value.cancelledAt = iso(req.cancelled_at);
      if (req.cancelled_by) value.cancelledBy = req.cancelled_by;
      return proxyFor(value, (target: any) => {
        saveRestartRowFull(db, target);
      });
    },
    save(value: any) {
      saveRestartRowFull(db, raw(value));
    },
    set(value: any) {
      const plain = raw(value);
      saveRestartRowFull(db, plain);
      return restart.get();
    },
  };


  function saveRestartRowFull(db: any, value: any): void {
    saveRestartRow(db, value);
    const at = (key: string) => Date.parse(String(value?.[key] ?? "")) || null;
    db.query("UPDATE restart SET by = ?, wait_ms = ?, started_at = ?, completed_at = ?, cancelled_at = ?, cancelled_by = ? WHERE id = 1").run(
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
